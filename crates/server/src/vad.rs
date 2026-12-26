//! Voice activity detection: Silero VAD v4 at 16 kHz and the rules sherpa-onnx makes utterances with, without either's
//! library. The same probabilities (to rounding) and, to the sample, the same utterances: `tests/fixtures/vad.py` makes
//! the recordings the tests compare with.
//!
//! The network is k2-fsa's export of silero-vad v4 (MIT, Copyright (c) 2020-present Silero Team); `assets/silero.bin`
//! holds its weights in the order `Net::new` takes them.

pub const RATE: usize = 16_000;
pub const WINDOW: usize = 512;
/// Beyond this much speech without a pause, a short one ends the utterance.
const LONG: usize = 30 * RATE;
const LONG_SILENCE: f32 = 0.1;
const LONG_THRESHOLD: f32 = 0.9;

const PAD: usize = 96;
const TAP: usize = 256;
const HOP: usize = 64;
const BINS: usize = 129;
const FRAMES: usize = 8;
const HIDDEN: usize = 64;

/// A convolution over time with a kernel of 1: `weights[output][input]`.
struct Point {
    inputs: usize,
    weights: &'static [f32],
    bias: &'static [f32],
}

/// Two convolutions, over time per channel and then across channels, beside a shortcut.
struct Block {
    over: &'static [f32],
    over_bias: &'static [f32],
    across: Point,
    shortcut: Option<Point>,
}

struct Lstm {
    input: &'static [f32],
    state: &'static [f32],
    bias: &'static [f32],
}

struct Net {
    basis: &'static [f32],
    smooth: &'static [f32],
    blocks: [Block; 4],
    between: [Point; 4],
    lstm: [Lstm; 2],
    out: Point,
}

static WEIGHTS: std::sync::LazyLock<Vec<f32>> = std::sync::LazyLock::new(|| {
    let bytes = include_bytes!("../assets/silero.bin");
    bytes.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect()
});

static NET: std::sync::LazyLock<Net> = std::sync::LazyLock::new(Net::new);

fn dot(a: &[f32], b: &[f32]) -> f32 {
    let mut lanes = [0.0f32; 8];
    let (a8, b8) = (a.chunks_exact(8), b.chunks_exact(8));
    let rest: f32 = a8.remainder().iter().zip(b8.remainder()).map(|(x, y)| x * y).sum();
    for (x, y) in a8.zip(b8) {
        for lane in 0..8 {
            lanes[lane] += x[lane] * y[lane];
        }
    }
    lanes.iter().sum::<f32>() + rest
}

fn relu(values: &mut [f32]) {
    values.iter_mut().for_each(|v| *v = v.max(0.0));
}

fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

impl Point {
    /// `frames[time * inputs + channel]` to the outputs of every `stride`th time.
    fn run(&self, frames: &[f32], stride: usize) -> Vec<f32> {
        frames
            .chunks_exact(self.inputs)
            .step_by(stride)
            .flat_map(|frame| self.weights.chunks_exact(self.inputs).zip(self.bias).map(|(w, b)| dot(w, frame) + b))
            .collect()
    }
}

impl Block {
    fn run(&self, frames: &[f32]) -> Vec<f32> {
        let channels = self.across.inputs;
        let times = frames.len() / channels;
        let mut over = vec![0.0; frames.len()];
        for time in 0..times {
            for tap in 0..5 {
                let Some(from) = (time + tap).checked_sub(2).filter(|from| *from < times) else { continue };
                for channel in 0..channels {
                    over[time * channels + channel] += self.over[channel * 5 + tap] * frames[from * channels + channel];
                }
            }
            for channel in 0..channels {
                over[time * channels + channel] += self.over_bias[channel];
            }
        }
        relu(&mut over);
        let mut out = self.across.run(&over, 1);
        let shortcut = self.shortcut.as_ref().map(|point| point.run(frames, 1));
        out.iter_mut().zip(shortcut.as_deref().unwrap_or(frames)).for_each(|(o, s)| *o += s);
        relu(&mut out);
        out
    }
}

impl Lstm {
    fn run(&self, x: &[f32], h: &mut [f32], c: &mut [f32]) {
        let gate = |gate: usize, unit: usize| {
            let row = gate * HIDDEN + unit;
            dot(&self.input[row * HIDDEN..][..HIDDEN], x) + dot(&self.state[row * HIDDEN..][..HIDDEN], h)
                + self.bias[row] + self.bias[4 * HIDDEN + row]
        };
        // ONNX's order: input, output, forget, cell.
        let gates: Vec<[f32; 4]> = (0..HIDDEN).map(|unit| [0, 1, 2, 3].map(|g| gate(g, unit))).collect();
        for (unit, [input, output, forget, cell]) in gates.into_iter().enumerate() {
            c[unit] = sigmoid(forget) * c[unit] + sigmoid(input) * cell.tanh();
            h[unit] = sigmoid(output) * c[unit].tanh();
        }
    }
}

impl Net {
    fn new() -> Self {
        let mut rest: &'static [f32] = &WEIGHTS;
        let mut take = |count: usize| {
            let (first, others) = rest.split_at(count);
            rest = others;
            first
        };
        let basis = take(2 * BINS * TAP);
        let smooth = take(7);
        let point = |take: &mut dyn FnMut(usize) -> &'static [f32], inputs: usize, outputs: usize| Point {
            inputs,
            weights: take(inputs * outputs),
            bias: take(outputs),
        };
        let block = |take: &mut dyn FnMut(usize) -> &'static [f32], inputs: usize, outputs: usize| Block {
            over: take(inputs * 5),
            over_bias: take(inputs),
            across: point(take, inputs, outputs),
            shortcut: (inputs != outputs).then(|| point(take, inputs, outputs)),
        };
        let blocks = [block(&mut take, 2 * BINS, 16), block(&mut take, 16, 32), block(&mut take, 32, 32), block(&mut take, 32, 64)];
        let mut point = |inputs: usize, outputs: usize| Point { inputs, weights: take(inputs * outputs), bias: take(outputs) };
        let out = point(HIDDEN, 1);
        let between = [point(16, 16), point(32, 32), point(32, 32), point(64, 64)];
        let mut lstm = || Lstm { input: take(4 * HIDDEN * HIDDEN), state: take(4 * HIDDEN * HIDDEN), bias: take(8 * HIDDEN) };
        let lstm = [lstm(), lstm()];
        assert!(rest.is_empty(), "the weights fit the network");
        Net { basis, smooth, blocks, between, lstm, out }
    }
}

/// The network's state for one stream.
struct State {
    h: [[f32; HIDDEN]; 2],
    c: [[f32; HIDDEN]; 2],
}

impl State {
    fn new() -> Self {
        State { h: [[0.0; HIDDEN]; 2], c: [[0.0; HIDDEN]; 2] }
    }

    /// How likely `window` holds speech, 0 to 1.
    fn probability(&mut self, window: &[f32]) -> f32 {
        let net = &*NET;
        // The window mirrored at both ends.
        let mirrored: Vec<f32> = (1..=PAD).rev().map(|n| window[n]).chain(window.iter().copied())
            .chain((2..PAD + 2).map(|n| window[WINDOW - n])).collect();
        // Per time: the magnitudes, then their logarithms less a smoothed mean over time.
        let mut frames = vec![0.0; FRAMES * 2 * BINS];
        let mut means = [0.0f32; FRAMES];
        for time in 0..FRAMES {
            let piece = &mirrored[time * HOP..][..TAP];
            let (magnitudes, logs) = frames[time * 2 * BINS..][..2 * BINS].split_at_mut(BINS);
            for bin in 0..BINS {
                let real = dot(&net.basis[bin * TAP..][..TAP], piece);
                let imaginary = dot(&net.basis[(BINS + bin) * TAP..][..TAP], piece);
                magnitudes[bin] = (real * real + imaginary * imaginary).sqrt();
                logs[bin] = (1.0 + magnitudes[bin] * 1_048_576.0).ln();
            }
            means[time] = logs.iter().sum::<f32>() / BINS as f32;
        }
        let around: Vec<f32> = [3, 2, 1].into_iter().chain(0..FRAMES).chain([FRAMES - 2, FRAMES - 3, FRAMES - 4]).map(|n| means[n]).collect();
        let mean = around.windows(7).map(|seven| dot(seven, net.smooth)).sum::<f32>() / FRAMES as f32;
        for frame in frames.chunks_exact_mut(2 * BINS) {
            frame[BINS..].iter_mut().for_each(|log| *log -= mean);
        }
        for ((block, between), stride) in net.blocks.iter().zip(&net.between).zip([2, 2, 2, 1]) {
            frames = between.run(&block.run(&frames), stride);
            relu(&mut frames);
        }
        let mut sum = 0.0;
        let times = frames.len() / HIDDEN;
        for frame in frames.chunks_exact(HIDDEN) {
            net.lstm[0].run(frame, &mut self.h[0], &mut self.c[0]);
            let first = self.h[0];
            net.lstm[1].run(&first, &mut self.h[1], &mut self.c[1]);
            let mut top = self.h[1];
            relu(&mut top);
            sum += sigmoid(net.out.run(&top, 1)[0]);
        }
        sum / times as f32
    }
}

/// An utterance cut from the stream: the index of its first sample since the detector began, and its samples.
pub type Segment = (usize, Vec<f32>);

/// Finds utterances in a stream of windows, as sherpa-onnx's `VoiceActivityDetector` over `SileroVadModel`.
pub struct Detector {
    threshold: f32,
    silence: usize,
    min_speech: usize,
    state: State,
    /// Samples seen, and where the speech and the silence now going on began (0: neither).
    seen: usize,
    speech_from: usize,
    silent_from: usize,
    triggered: bool,
    /// The recent samples, from index `head` on.
    buffer: Vec<f32>,
    head: usize,
    /// The utterance in progress starts here.
    start: Option<usize>,
}

/// Samples of `seconds`, rounded as sherpa does.
pub fn samples(seconds: f32) -> usize {
    (RATE as f32 * seconds) as usize
}

impl Detector {
    pub fn new(threshold: f32, silence: f32, min_speech: f32) -> Self {
        Detector {
            threshold,
            silence: samples(silence),
            min_speech: samples(min_speech),
            state: State::new(),
            seen: 0,
            speech_from: 0,
            silent_from: 0,
            triggered: false,
            buffer: vec![],
            head: 0,
            start: None,
        }
    }

    pub fn reset(&mut self) {
        self.state = State::new();
        (self.seen, self.speech_from, self.silent_from, self.triggered) = (0, 0, 0, false);
        self.buffer.clear();
        self.head = 0;
        self.start = None;
    }

    /// Where the utterance in progress starts.
    pub fn speaking(&self) -> Option<usize> {
        self.start
    }

    /// In an utterance: how long it has been silent, and where the utterance ends if it stays so.
    pub fn pause(&self) -> Option<(usize, usize)> {
        let (_, silence) = self.rules();
        (self.start.is_some() && self.silent_from > 0).then(|| {
            // It ends with the first window that completes the pause, which is cut off to the sample.
            (self.seen - self.silent_from, self.silent_from + silence.div_ceil(WINDOW) * WINDOW - silence)
        })
    }

    /// The threshold and the pause that end an utterance, tightened once it is long.
    fn rules(&self) -> (f32, usize) {
        if self.buffer.len() > LONG { (LONG_THRESHOLD, samples(LONG_SILENCE)) } else { (self.threshold, self.silence) }
    }

    /// Takes the next window; the utterance it ends.
    pub fn accept(&mut self, window: &[f32]) -> Option<Segment> {
        let (threshold, silence) = self.rules();
        self.buffer.extend_from_slice(window);
        let tail = self.head + self.buffer.len();
        let look_back = 2 * WINDOW + self.min_speech;
        if self.speech(window, threshold, silence) {
            if self.start.is_none() {
                self.start = Some(tail.saturating_sub(look_back).max(self.head));
            }
            return None;
        }
        let ended = self.start.take().map(|start| {
            let end = tail - silence;
            let audio = self.buffer[start - self.head..end - self.head].to_vec();
            self.drop_until(end);
            (start, audio)
        });
        if ended.is_none() {
            self.drop_until(tail.saturating_sub(look_back));
        }
        ended
    }

    fn drop_until(&mut self, index: usize) {
        if index > self.head {
            self.buffer.drain(..index - self.head);
            self.head = index;
        }
    }

    fn speech(&mut self, window: &[f32], threshold: f32, silence: usize) -> bool {
        let probability = self.state.probability(window);
        self.seen += WINDOW;
        if probability > threshold {
            self.silent_from = 0;
            if self.speech_from == 0 {
                self.speech_from = self.seen;
                return false;
            }
            self.triggered |= self.seen - self.speech_from >= self.min_speech;
            return self.triggered;
        }
        if !self.triggered {
            if probability < threshold {
                (self.speech_from, self.silent_from) = (0, 0);
            }
            return false;
        }
        if probability > (threshold - 0.15).max(0.01) {
            return true; // not sure of the end yet
        }
        if self.silent_from == 0 {
            self.silent_from = self.seen;
        }
        if self.seen - self.silent_from < silence {
            return true;
        }
        (self.speech_from, self.silent_from, self.triggered) = (0, 0, false);
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hears_what_onnx_runtime_hears() {
        for (pcm, expected) in super::super::segmenter_tests::recordings() {
            let mut state = State::new();
            let mut worst = 0.0f32;
            for (window, probability) in pcm.chunks_exact(WINDOW).zip(expected["probabilities"].as_array().unwrap()) {
                worst = worst.max((state.probability(window) - probability.as_f64().unwrap() as f32).abs());
            }
            println!("{:.0} s: at most {worst:e} apart", pcm.len() as f32 / RATE as f32);
            assert!(worst < 1e-3, "{worst}");
        }
    }
}
