//! Parakeet TDT 0.6B v3: 16 kHz speech to text. sherpa-onnx's 8-bit export and what its recognizer does with it:
//! log-mel features, a FastConformer encoder of 24 layers, greedy search with a transducer that also predicts how many
//! frames to skip.
//!
//! The 8-bit products are ONNX's to the integer. The model still answers a change of 1e-7 in its input with some 8 % in
//! the encoder's output (each tensor's scale hangs on its largest value), so two correct implementations, or versions of
//! one, agree on the words as often as one agrees with itself under such noise.

use crate::features::{Features, MELS};
use crate::matrix::{quantize_whole, After, Aligned, LinearI8, Quantized};
use crate::nn::{glu, no_extra, silu, Depthwise, LayerNorm, Memory, Packed};
use crate::onnx::{with_file, Model};
use crate::pool::{pool, Out};
use anyhow::{ensure, Context, Result};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::Mutex;

const WIDTH: usize = 1024;
const HEADS: usize = 8;
const HEAD: usize = WIDTH / HEADS;
const LAYERS: usize = 24;
const STATE: usize = 640;
/// More tokens than this at one frame are a loop.
const TOKENS_PER_FRAME: usize = 5;

fn scalar(model: &Model, name: &str) -> Result<f32> { Ok(model.floats(name)?[0]) }

/// The product a quantised node makes: `node`_quant with its weights, scale and zero point.
fn product(model: &Model, node: &str, bias: Option<Vec<f32>>) -> Result<LinearI8> {
    let name = format!("{node}_quant");
    let weight = model.read_by(&name, 1)?;
    // [inputs, outputs] in a product, [outputs, inputs, 1..] in a convolution of width 1.
    let convolution = weight.shape.len() > 2;
    let (a, b) = (weight.shape[0], weight.shape[1]);
    let (inputs, outputs) = if convolution { (b * weight.shape[2..].iter().product::<usize>(), a) } else { (a, b) };
    let (values, signed) = weight.quantized()?;
    let zero = model.read_by(&name, 3)?.quantized()?.0[0];
    let flip = if signed { 128 } else { 0 }; // stored as unsigned: both weights and zero point move by 128
    let scale = weight_scale(model, node)?;
    Ok(LinearI8::new(inputs, outputs, |i, o| values[if convolution { o * inputs + i } else { i * outputs + o }] ^ flip, zero ^ flip, scale, bias.as_deref()))
}

/// The weights' scale: the constant that a quantised node's scales are multiplied from.
fn weight_scale(model: &Model, node: &str) -> Result<f32> {
    let scales = model.node(&format!("{node}_quant_scales_mul"))?;
    let name = scales.inputs.iter().find(|name| model.tensor(name).is_ok()).context("no weight scale")?;
    scalar(model, name)
}

/// A depthwise convolution over whole numbers: exact, and scaled afterwards.
fn depthwise(model: &Model, node: &str) -> Result<(Depthwise, f32)> {
    let name = format!("{node}_quant");
    let weight = model.read_by(&name, 1)?;
    let zero = model.read_by(&name, 3)?.quantized()?.0[0] as f32;
    let values: Vec<f32> = weight.quantized()?.0.iter().map(|w| *w as f32 - zero).collect();
    let channels = weight.shape[0];
    Ok((Depthwise::new(channels, values.len() / channels, 1, &values, &vec![0.0; channels]), weight_scale(model, node)?))
}

fn norm(model: &Model, name: &str) -> Result<LayerNorm> {
    Ok(LayerNorm { weight: model.floats(&format!("{name}.weight"))?, bias: model.floats(&format!("{name}.bias"))?, epsilon: 1e-5 })
}

struct FeedForward { norm: LayerNorm, widen: LinearI8, narrow: LinearI8 }
struct Layer {
    first: FeedForward,
    attention_norm: LayerNorm, query: LinearI8, key: LinearI8, value: LinearI8, positions: LinearI8, out: LinearI8, to_keys: Vec<f32>, to_positions: Vec<f32>,
    mix_norm: LayerNorm, gates: LinearI8, along: Depthwise, along_scale: f32, along_bias: Vec<f32>, mix: LinearI8,
    second: FeedForward,
    norm: LayerNorm,
}

/// Convolutions that make one row of 1024 from 8 feature rows.
struct Reduce { first: LinearI8, blocks: Vec<(Depthwise, f32, Vec<f32>, LinearI8)>, out: LinearI8 }
const CHANNELS: usize = 256;

struct Encoder { reduce: Reduce, positions: Vec<f32>, layers: Vec<Layer> }

fn each_row(x: &mut [f32], width: usize, change: &(dyn Fn(usize, &mut [f32]) + Sync)) {
    let (rows, out) = (x.len() / width, Out::new(x));
    pool().run(rows.div_ceil(8), &|task| {
        for row in task * 8..((task + 1) * 8).min(rows) { change(row, unsafe { out.slice(row * width, width) }); }
    });
}

fn apply(linear: &LinearI8, rows: usize, x: &Quantized) -> Aligned<f32> {
    let mut y = Aligned::any(rows * linear.outputs);
    linear.apply(rows, x, &mut y, After::Store);
    y
}

fn relu(x: &mut [f32]) { x.iter_mut().for_each(|x| *x = x.max(0.0)); }

impl Reduce {
    fn load(model: &Model) -> Result<Reduce> {
        let bias = |name: &str| model.floats(name);
        Ok(Reduce {
            first: product(model, "/pre_encode/conv/conv.0/Conv", Some(bias("pre_encode.conv.0.bias")?))?,
            blocks: [2, 5].iter().map(|i| {
                let (along, scale) = depthwise(model, &format!("/pre_encode/conv/conv.{i}/Conv"))?;
                Ok((along, scale, bias(&format!("pre_encode.conv.{i}.bias"))?, product(model, &format!("/pre_encode/conv/conv.{}/Conv", i + 1), Some(bias(&format!("pre_encode.conv.{}.bias", i + 1))?))?))
            }).collect::<Result<_>>()?,
            out: product(model, "/pre_encode/out/MatMul", Some(bias("pre_encode.out.bias")?))?,
        })
    }

    /// 3 by 3 convolutions, 1 of padding, every other row and column.
    fn apply(&self, features: &[f32]) -> Aligned<f32> {
        let (mut rows, mut columns) = (features.len() / MELS, MELS);
        let half = |n: usize| (n - 1) / 2 + 1;
        let (r, c) = (half(rows), half(columns));
        let mut windows = Aligned::zeroed(r * c * 9);
        each_row(&mut windows, c * 9, &|row, line| {
            for (column, window) in line.chunks_exact_mut(9).enumerate() {
                for (k, x) in window.iter_mut().enumerate() {
                    let (y, z) = ((2 * row + k / 3).wrapping_sub(1), (2 * column + k % 3).wrapping_sub(1));
                    if y < rows && z < columns { *x = features[y * columns + z]; }
                }
            }
        });
        let mut x = Aligned::any(r * c * CHANNELS);
        self.first.apply(r * c, &Quantized::new(r * c, 9, &windows), &mut x, After::Map(&relu));
        (rows, columns) = (r, c);
        let nothing = vec![0f32; CHANNELS];
        for (along, scale, bias, mix) in &self.blocks {
            let by = quantize_whole(&mut x) * scale;
            let (r, c) = (half(rows), half(columns));
            let mut y = Aligned::any(r * c * CHANNELS);
            each_row(&mut y, c * CHANNELS, &|row, line| {
                for (column, out) in line.chunks_exact_mut(CHANNELS).enumerate() {
                    along.row(|k| {
                        let (y, z) = ((2 * row + k / 3).wrapping_sub(1), (2 * column + k % 3).wrapping_sub(1));
                        if y < rows && z < columns { &x[(y * columns + z) * CHANNELS..][..CHANNELS] } else { &nothing }
                    }, out);
                    for (y, b) in out.iter_mut().zip(bias) { *y = *y * by + b; }
                }
            });
            (rows, columns) = (r, c);
            x = Aligned::any(r * c * CHANNELS);
            mix.apply(r * c, &Quantized::new(r * c, CHANNELS, &y), &mut x, After::Map(&relu));
        }
        // Channel by channel, not column by column.
        let mut turned = Aligned::any(rows * columns * CHANNELS);
        each_row(&mut turned, columns * CHANNELS, &|row, line| {
            for (i, y) in line.iter_mut().enumerate() { *y = x[(row * columns + i % columns) * CHANNELS + i / columns]; }
        });
        apply(&self.out, rows, &Quantized::new(rows, columns * CHANNELS, &turned))
    }
}

impl FeedForward {
    fn load(model: &Model, layer: usize, name: &str) -> Result<FeedForward> {
        let part = |i: usize| product(model, &format!("/layers.{layer}/{name}/linear{i}/MatMul"), model.floats(&format!("layers.{layer}.{name}.linear{i}.bias")).ok());
        Ok(FeedForward { norm: norm(model, &format!("layers.{layer}.norm_{name}"))?, widen: part(1)?, narrow: part(2)? })
    }
    /// x += half of what it makes of x.
    fn apply(&self, rows: usize, x: &mut [f32], work: &mut Work) {
        let Work { narrow, wide } = work;
        narrow[..rows * WIDTH].copy_from_slice(x);
        each_row(&mut narrow[..rows * WIDTH], WIDTH, &|_, line| self.norm.row(line));
        wide.grow(rows * self.widen.outputs);
        self.widen.apply(rows, &Quantized::new(rows, WIDTH, narrow), wide, After::Map(&silu));
        self.narrow.apply(rows, &Quantized::new(rows, self.widen.outputs, wide), x, After::Onto(0.5));
    }
}

#[derive(Default)]
struct Work { narrow: Aligned<f32>, wide: Aligned<f32> }

impl Layer {
    fn load(model: &Model, i: usize) -> Result<Layer> {
        let part = |name: &str| product(model, &format!("/layers.{i}/{name}"), None);
        let along = format!("/layers.{i}/conv/depthwise_conv/Conv");
        let (depthwise, along_scale) = depthwise(model, &along)?;
        Ok(Layer {
            first: FeedForward::load(model, i, "feed_forward1")?,
            attention_norm: norm(model, &format!("layers.{i}.norm_self_att"))?,
            query: part("self_attn/linear_q/MatMul")?, key: part("self_attn/linear_k/MatMul")?, value: part("self_attn/linear_v/MatMul")?,
            positions: part("self_attn/linear_pos/MatMul")?, out: part("self_attn/linear_out/MatMul")?,
            to_keys: model.floats(&format!("layers.{i}.self_attn.pos_bias_u"))?, to_positions: model.floats(&format!("layers.{i}.self_attn.pos_bias_v"))?,
            mix_norm: norm(model, &format!("layers.{i}.norm_conv"))?,
            gates: part("conv/pointwise_conv1/Conv")?, along: depthwise, along_scale,
            along_bias: model.read_by(&format!("{along}_output_0_bias_reshape_output"), 0)?.floats()?,
            mix: part("conv/pointwise_conv2/Conv")?,
            second: FeedForward::load(model, i, "feed_forward2")?,
            norm: norm(model, &format!("layers.{i}.norm_out"))?,
        })
    }

    fn attend(&self, rows: usize, x: &mut [f32], positions: &Quantized) {
        let mut normed = Aligned::of(x);
        each_row(&mut normed, WIDTH, &|_, line| self.attention_norm.row(line));
        let normed = Quantized::new(rows, WIDTH, &normed);
        let queries = apply(&self.query, rows, &normed);
        let memory = Memory::new(rows, HEADS, &apply(&self.key, rows, &normed), &apply(&self.value, rows, &normed));
        // Distances from rows - 1 (the last row looking at the first) down to -(rows - 1).
        let distances = 2 * rows - 1;
        let made = apply(&self.positions, distances, positions);
        let mut places: Vec<Packed> = (0..HEADS).map(|_| Packed::new(HEAD, distances)).collect();
        let out = Out::new(&mut places);
        pool().run(HEADS, &|h| unsafe { out.slice(h, 1) }[0].fill(|d, at| made[(at * HEADS + h) * HEAD + d]));
        let (mut to_keys, mut to_positions) = (Aligned::of(&queries), queries);
        for (queries, bias) in [(&mut to_keys, &self.to_keys), (&mut to_positions, &self.to_positions)] {
            each_row(queries, WIDTH, &|_, line| line.iter_mut().zip(bias).for_each(|(q, b)| *q += b));
        }
        let mut seen = Aligned::any(rows * WIDTH);
        memory.attend_near(rows, &to_keys, 1.0 / (HEAD as f32).sqrt(), Some((&to_positions, &places)), &no_extra, &mut seen);
        self.out.apply(rows, &Quantized::new(rows, WIDTH, &seen), x, After::Onto(1.0));
    }

    fn convolve(&self, rows: usize, x: &mut [f32], work: &mut Work) {
        let Work { narrow, wide } = work;
        narrow[..rows * WIDTH].copy_from_slice(x);
        each_row(&mut narrow[..rows * WIDTH], WIDTH, &|_, line| self.mix_norm.row(line));
        wide.grow(rows * 2 * WIDTH);
        self.gates.apply(rows, &Quantized::new(rows, WIDTH, narrow), wide, After::Store);
        each_row(&mut narrow[..rows * WIDTH], WIDTH, &|row, line| {
            let (values, gates) = wide[row * 2 * WIDTH..][..2 * WIDTH].split_at(WIDTH);
            line.copy_from_slice(values);
            glu(line, gates);
        });
        let by = quantize_whole(&mut narrow[..rows * WIDTH]) * self.along_scale;
        let (nothing, side) = ([0f32; WIDTH], self.along.kernel / 2);
        each_row(&mut wide[..rows * WIDTH], WIDTH, &|row, line| {
            self.along.row(|k| match (row + k).checked_sub(side) {
                Some(at) if at < rows => &narrow[at * WIDTH..][..WIDTH],
                _ => &nothing,
            }, line);
            for (y, b) in line.iter_mut().zip(&self.along_bias) { *y = *y * by + b; }
            silu(line);
        });
        self.mix.apply(rows, &Quantized::new(rows, WIDTH, wide), x, After::Onto(1.0));
    }
}

impl Encoder {
    fn load(model: &Model) -> Result<Encoder> {
        Ok(Encoder {
            reduce: Reduce::load(model)?,
            positions: model.read_by("/pos_enc/Slice", 0)?.floats()?,
            layers: (0..LAYERS).map(|i| Layer::load(model, i)).collect::<Result<_>>()?,
        })
    }

    /// Rows of 1024, one per 80 ms; None once stopped.
    fn encode(&self, features: &[f32], stop: &AtomicBool) -> Option<Aligned<f32>> {
        let mut x = self.reduce.apply(features);
        let rows = x.len() / WIDTH;
        let middle = self.positions.len() / WIDTH / 2; // of the table: distance 0
        let positions = Quantized::new(2 * rows - 1, WIDTH, &self.positions[(middle + 1 - rows) * WIDTH..(middle + rows) * WIDTH]);
        let mut work = Work::default();
        work.narrow.grow(rows * WIDTH);
        for layer in &self.layers {
            if stop.load(Relaxed) { return None; }
            layer.first.apply(rows, &mut x, &mut work);
            layer.attend(rows, &mut x, &positions);
            layer.convolve(rows, &mut x, &mut work);
            layer.second.apply(rows, &mut x, &mut work);
            each_row(&mut x, WIDTH, &|_, line| layer.norm.row(line));
        }
        Some(x)
    }
}

/// The part that knows the text so far: an embedding and two LSTM layers.
struct Predictor { embedding: Vec<u8>, scale: f32, zero: f32, layers: Vec<Lstm> }
struct Lstm { input: LinearI8, state: LinearI8 }
#[derive(Clone, Default)]
struct State { hidden: [Vec<f32>; 2], cell: [Vec<f32>; 2] }

impl Predictor {
    fn load(model: &Model) -> Result<Predictor> {
        let read = |i: usize| model.read_by("/Transpose_output_0_DequantizeLinear", i);
        Ok(Predictor {
            embedding: model.read_by("/embed/Gather", 0)?.quantized()?.0,
            scale: read(1)?.floats()?[0],
            zero: read(2)?.quantized()?.0[0] as f32,
            layers: ["/dec_rnn/lstm/LSTM_quant", "/dec_rnn/lstm/LSTM_1_quant"].iter().map(|node| {
                let bias = model.read_by(node, 3)?.floats()?;
                let part = |weight: usize, scale: usize, bias: &[f32]| -> Result<LinearI8> {
                    let (values, signed) = model.read_by(node, weight)?.quantized()?;
                    ensure!(signed && values.len() == STATE * 4 * STATE, "an LSTM of another kind");
                    Ok(LinearI8::new(STATE, 4 * STATE, |i, o| values[i * 4 * STATE + o] ^ 128, 128, model.read_by(node, scale)?.floats()?[0], Some(bias)))
                };
                Ok(Lstm { input: part(1, 8, &bias[..4 * STATE])?, state: part(2, 10, &bias[4 * STATE..])? })
            }).collect::<Result<_>>()?,
        })
    }

    /// What it says after `token`; `state` moves on.
    fn next(&self, token: usize, state: &mut State) -> Vec<f32> {
        let mut x: Vec<f32> = self.embedding[token * STATE..(token + 1) * STATE].iter().map(|b| (*b as f32 - self.zero) * self.scale).collect();
        for (i, layer) in self.layers.iter().enumerate() {
            let mut gates = apply(&layer.input, 1, &Quantized::new(1, STATE, &x));
            layer.state.apply(1, &Quantized::new(1, STATE, &state.hidden[i]), &mut gates, After::Onto(1.0));
            // ONNX's order: input, output, forget, cell.
            let sigmoid = |x: f32| 1.0 / (1.0 + (-x).exp());
            for n in 0..STATE {
                let cell = sigmoid(gates[2 * STATE + n]) * state.cell[i][n] + sigmoid(gates[n]) * gates[3 * STATE + n].tanh();
                state.cell[i][n] = cell;
                x[n] = sigmoid(gates[STATE + n]) * cell.tanh();
            }
            state.hidden[i].copy_from_slice(&x);
        }
        x
    }
}

struct Joiner { encoded: LinearI8, predicted: LinearI8, out: LinearI8 }

impl Joiner {
    fn load(model: &Model) -> Result<Joiner> {
        let part = |node: &str, bias: &str| product(model, node, Some(model.floats(bias)?));
        Ok(Joiner { encoded: part("/enc/MatMul", "enc.bias")?, predicted: part("/pred/MatMul", "pred.bias")?, out: part("/joint_net/joint_net.2/MatMul", "joint_net.2.bias")? })
    }
}

pub struct Parakeet { features: Features, encoder: Encoder, predictor: Predictor, joiner: Joiner, symbols: Vec<String>, start: (Vec<f32>, State), one: Mutex<()> }

fn largest(x: &[f32]) -> usize { x.iter().enumerate().fold((0, f32::NEG_INFINITY), |best, (i, x)| if *x > best.1 { (i, *x) } else { best }).0 }

impl Drop for Parakeet {
    fn drop(&mut self) { crate::matrix::drop_spares(); }
}

impl Parakeet {
    pub fn load(dir: &Path) -> Result<Parakeet> {
        let _session = pool().session();
        let base = dir.join("parakeet");
        let text = std::fs::read_to_string(base.join("tokens.txt")).context("tokens.txt")?;
        let symbols: Vec<String> = text.lines().filter_map(|line| line.rsplit_once(' ')).map(|(symbol, _)| symbol.replace('\u{2581}', " ")).collect();
        ensure!(symbols.last().is_some_and(|last| last == "<blk>"), "tokens.txt: another vocabulary");
        let encoder = with_file(&base.join("encoder.int8.onnx"), Encoder::load)?;
        let predictor = with_file(&base.join("decoder.int8.onnx"), Predictor::load)?;
        let joiner = with_file(&base.join("joiner.int8.onnx"), Joiner::load)?;
        let zeros = || [vec![0f32; STATE], vec![0f32; STATE]];
        let mut state = State { hidden: zeros(), cell: zeros() };
        let said = predictor.next(symbols.len() - 1, &mut state);
        Ok(Parakeet { features: Features::new(), encoder, predictor, joiner, symbols, start: (said, state), one: Mutex::new(()) })
    }

    fn search(&self, encoded: &[f32], stop: &AtomicBool) -> Option<Vec<usize>> {
        let blank = self.symbols.len() - 1;
        let predicted = |said: &[f32]| apply(&self.joiner.predicted, 1, &Quantized::new(1, STATE, said));
        let (mut said, mut state) = (predicted(&self.start.0), self.start.1.clone());
        let (mut tokens, mut here, mut frame) = (vec![], 0, 0);
        let mut heard: Option<(usize, Aligned<f32>)> = None;
        while frame < encoded.len() / WIDTH {
            if stop.load(Relaxed) { return None; }
            if heard.as_ref().is_none_or(|(at, _)| *at != frame) {
                heard = Some((frame, apply(&self.joiner.encoded, 1, &Quantized::new(1, WIDTH, &encoded[frame * WIDTH..][..WIDTH]))));
            }
            let both: Vec<f32> = heard.as_ref()?.1.iter().zip(said.iter()).map(|(a, b)| (a + b).max(0.0)).collect();
            let scores = apply(&self.joiner.out, 1, &Quantized::new(1, STATE, &both));
            let token = largest(&scores[..=blank]);
            let mut skip = largest(&scores[blank + 1..]);
            if token != blank {
                tokens.push(token);
                said = predicted(&self.predictor.next(token, &mut state));
                here += 1;
            }
            if skip > 0 { here = 0; }
            if here >= TOKENS_PER_FRAME || (token == blank && skip == 0) { (here, skip) = (0, 1); }
            frame += skip;
        }
        Some(tokens)
    }

    /// None once stopped.
    pub fn transcribe(&self, samples: &[f32], stop: &AtomicBool) -> Option<String> {
        if samples.len() < 160 { return Some(String::new()); }
        let _one = self.one.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if stop.load(Relaxed) { return None; }
        let _session = pool().session();
        let encoded = self.encoder.encode(&self.features.compute(samples), stop)?;
        let text: String = self.search(&encoded, stop)?.iter().map(|t| self.symbols[*t].as_str()).collect();
        Some(text.trim().to_string())
    }
}

impl crate::Stt for Parakeet {
    fn transcribe(&self, samples: &[f32], stop: &AtomicBool) -> Result<Option<String>> { Ok(Parakeet::transcribe(self, samples, stop)) }
}

/// Against sherpa-onnx's files under ONNX Runtime; the environment as in supertonic.rs.
#[cfg(test)]
mod reference {
    use super::*;
    use crate::supertonic::reference::{read, snr};

    #[test]
    #[ignore = "needs the models and reference tensors"]
    fn matches_the_reference() {
        let start = std::time::Instant::now();
        let stt = Parakeet::load(Path::new(&std::env::var("PI_SPEECH_MODELS").unwrap())).unwrap();
        println!("loaded in {:.0} ms", start.elapsed().as_secs_f64() * 1e3);
        let _session = pool().session();
        let zeros = || [vec![0f32; STATE], vec![0f32; STATE]];
        let mut state = State { hidden: zeros(), cell: zeros() };
        let said: Vec<Vec<f32>> = [8192, 100, 2000, 7].iter().map(|t| stt.predictor.next(*t, &mut state)).collect();
        println!("predictor {:.0} dB", snr(&read("predicted"), &said.concat()));
        let encoded = apply(&stt.joiner.encoded, 1, &Quantized::new(1, WIDTH, &read("short.encoded")[5 * WIDTH..][..WIDTH]));
        let predicted = apply(&stt.joiner.predicted, 1, &Quantized::new(1, STATE, &read("predicted")[STATE..2 * STATE]));
        let both: Vec<f32> = encoded.iter().zip(predicted.iter()).map(|(a, b)| (a + b).max(0.0)).collect();
        println!("joiner {:.0} dB", snr(&read("joined"), &apply(&stt.joiner.out, 1, &Quantized::new(1, STATE, &both))));
        for case in ["short", "medium", "long"] {
            let of = |part: &str| read(&format!("{case}.{part}"));
            let features = stt.features.compute(&of("audio"));
            let given = of("features");
            println!("{case}: features {:.0} dB", snr(&given, &features));
            let mut x = stt.encoder.reduce.apply(&given);
            print!("  reduced {:.0}", snr(&of("reduced"), &x));
            let rows = x.len() / WIDTH;
            let middle = stt.encoder.positions.len() / WIDTH / 2;
            let positions = Quantized::new(2 * rows - 1, WIDTH, &stt.encoder.positions[(middle + 1 - rows) * WIDTH..(middle + rows) * WIDTH]);
            let mut work = Work::default();
            work.narrow.grow(rows * WIDTH);
            for (i, layer) in stt.encoder.layers.iter().enumerate().take(6) {
                layer.first.apply(rows, &mut x, &mut work);
                if i == 0 { print!(", feed-forward {:.0}", snr(&of("ff"), &x)); }
                layer.attend(rows, &mut x, &positions);
                if i == 0 { print!(", attention {:.0}", snr(&of("attn"), &x)); }
                layer.convolve(rows, &mut x, &mut work);
                if i == 0 { print!(", convolution {:.0}", snr(&of("conv"), &x)); }
                layer.second.apply(rows, &mut x, &mut work);
                each_row(&mut x, WIDTH, &|_, line| layer.norm.row(line));
                if [0, 1, 5].contains(&i) { print!(", layer {i} {:.0}", snr(&of(&format!("layer{i}")), &x)); }
            }
            let encoded = stt.encoder.encode(&given, &AtomicBool::new(false)).unwrap();
            println!(", all {:.0} dB", snr(&of("encoded"), &encoded));
            println!("  {}", stt.transcribe(&of("audio"), &AtomicBool::new(false)).unwrap());
        }
    }
}

#[cfg(test)]
mod speed {
    use super::*;
    use crate::supertonic::reference::read;
    use std::time::{Duration, Instant};

    /// Times for the reference cases' audio, with a pause before each.
    #[test]
    #[ignore = "a measurement; needs the models and reference tensors"]
    fn speed() {
        let stt = Parakeet::load(Path::new(&std::env::var("PI_SPEECH_MODELS").unwrap())).unwrap();
        let runs: usize = std::env::var("RUNS").ok().and_then(|x| x.parse().ok()).unwrap_or(9);
        for case in ["short", "medium", "long"] {
            let audio = read(&format!("{case}.audio"));
            let mut times: Vec<[f64; 4]> = (0..runs).map(|_| {
                std::thread::sleep(Duration::from_millis(400));
                let _session = pool().session();
                let start = Instant::now();
                let ms = || start.elapsed().as_secs_f64() * 1e3;
                let features = stt.features.compute(&audio);
                let a = ms();
                let encoded = stt.encoder.encode(&features, &AtomicBool::new(false)).unwrap();
                let b = ms();
                stt.search(&encoded, &AtomicBool::new(false)).unwrap();
                [ms(), a, b - a, ms() - b]
            }).collect();
            times.sort_by(|a, b| a[0].total_cmp(&b[0]));
            let m = times[runs / 2];
            if std::env::var("PARTS").is_ok() {
                std::thread::sleep(Duration::from_millis(400));
                let _session = pool().session();
                let mut at = [0f64; 6];
                let mut timed = |i: usize, f: &mut dyn FnMut()| { let start = Instant::now(); f(); at[i] += start.elapsed().as_secs_f64() * 1e3; };
                let features = stt.features.compute(&audio);
                let mut x = Aligned::default();
                timed(0, &mut || x = stt.encoder.reduce.apply(&features));
                let rows = x.len() / WIDTH;
                let middle = stt.encoder.positions.len() / WIDTH / 2;
                let positions = Quantized::new(2 * rows - 1, WIDTH, &stt.encoder.positions[(middle + 1 - rows) * WIDTH..(middle + rows) * WIDTH]);
                let mut work = Work::default();
                work.narrow.grow(rows * WIDTH);
                for layer in &stt.encoder.layers {
                    timed(1, &mut || layer.first.apply(rows, &mut x, &mut work));
                    timed(2, &mut || layer.attend(rows, &mut x, &positions));
                    timed(3, &mut || layer.convolve(rows, &mut x, &mut work));
                    timed(4, &mut || layer.second.apply(rows, &mut x, &mut work));
                    timed(5, &mut || each_row(&mut x, WIDTH, &|_, line| layer.norm.row(line)));
                }
                println!("  reduce {:.1}, feed-forward {:.1}, attention {:.1}, convolution {:.1}, feed-forward {:.1}, norm {:.1}", at[0], at[1], at[2], at[3], at[4], at[5]);
            }
            println!("{case:7} {:5.1} ms (best {:.1}): features {:.1}, encoder {:.1}, search {:.1}", m[0], times[0][0], m[1], m[2], m[3]);
        }
    }
}

#[cfg(test)]
mod corpus {
    use super::*;

    /// Writes the text of every PI_SPEECH_CLIPS/*.f32 (16 kHz floats), a line each, to PI_SPEECH_TEXTS.
    #[test]
    #[ignore = "needs the models and clips"]
    fn corpus() {
        let stt = Parakeet::load(Path::new(&std::env::var("PI_SPEECH_MODELS").unwrap())).unwrap();
        let mut files: Vec<_> = std::fs::read_dir(std::env::var("PI_SPEECH_CLIPS").unwrap()).unwrap().map(|f| f.unwrap().path()).collect();
        files.sort();
        let texts: Vec<String> = files.iter().map(|file| {
            let samples: Vec<f32> = std::fs::read(file).unwrap().chunks_exact(4).map(|b| f32::from_le_bytes(b.try_into().unwrap())).collect();
            stt.transcribe(&samples, &AtomicBool::new(false)).unwrap()
        }).collect();
        std::fs::write(std::env::var("PI_SPEECH_TEXTS").unwrap(), texts.join("\n") + "\n").unwrap();
    }
}
