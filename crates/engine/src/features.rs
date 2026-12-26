//! Log-mel features as sherpa-onnx computes them for NeMo models: kaldi-native-fbank's (Povey window, pre-emphasis,
//! edges mirrored) with librosa's mel filters, each filter normalised over the utterance.

use crate::pool::{pool, Out};

pub const MELS: usize = 128;
const WINDOW: usize = 400;
const SHIFT: usize = 160;
const FFT: usize = 512;

pub struct Features { window: Vec<f32>, filters: Vec<(usize, Vec<f32>)>, twiddles: Vec<(f32, f32)>, turns: Vec<(f32, f32)> }

impl Features {
    pub fn new() -> Features {
        let mel = |hz: f32| if hz <= 1000.0 { hz * 3.0 / 200.0 } else { 15.0 + 14.545_078 * (hz / 1000.0).ln() };
        let hz = |mel: f32| if mel <= 15.0 { 200.0 / 3.0 * mel } else { 1000.0 * ((mel - 15.0) * 0.068_751_775).exp() };
        let (top, step) = (mel(7600.0), mel(7600.0) / (MELS + 1) as f32);
        debug_assert!(top > 0.0);
        let filters = (0..MELS).map(|m| {
            let (left, middle, right) = (hz(m as f32 * step), hz((m + 1) as f32 * step), hz((m + 2) as f32 * step));
            let bins: Vec<(usize, f32)> = (0..=FFT / 2).map(|i| (i, 31.25 * i as f32)).filter(|(_, f)| *f > left && *f < right).map(|(i, f)| {
                let weight = if f <= middle { (f - left) / (middle - left) } else { (right - f) / (right - middle) };
                (i, weight * (2.0 / (right - left)))
            }).collect();
            (bins.first().map_or(0, |b| b.0), bins.iter().map(|b| b.1).collect())
        }).collect();
        let angle = |i: usize, n: usize| { let (sin, cos) = (-std::f64::consts::TAU * i as f64 / n as f64).sin_cos(); (cos as f32, sin as f32) };
        Features {
            window: (0..WINDOW).map(|i| (0.5 - 0.5 * (std::f64::consts::TAU * i as f64 / (WINDOW - 1) as f64).cos()).powf(0.85) as f32).collect(),
            filters,
            twiddles: (0..FFT / 4).map(|i| angle(i, FFT / 2)).collect(),
            turns: (0..=FFT / 4).map(|i| angle(i, FFT)).collect(),
        }
    }

    /// |spectrum|^2 of FFT real samples: a complex transform of half the size, then taken apart.
    fn power(&self, x: &[f32; FFT], out: &mut [f32; FFT / 2 + 1]) {
        const N: usize = FFT / 2;
        let mut z = [(0f32, 0f32); N];
        for (i, z) in z.iter_mut().enumerate() {
            let from = i.reverse_bits() >> (usize::BITS - N.trailing_zeros());
            *z = (x[2 * from], x[2 * from + 1]);
        }
        let mut size = 2;
        while size <= N {
            let skip = N / size;
            for block in z.chunks_exact_mut(size) {
                let (low, high) = block.split_at_mut(size / 2);
                for (k, (a, b)) in low.iter_mut().zip(high).enumerate() {
                    let t = self.twiddles[k * skip];
                    let turned = (b.0 * t.0 - b.1 * t.1, b.0 * t.1 + b.1 * t.0);
                    *b = (a.0 - turned.0, a.1 - turned.1);
                    *a = (a.0 + turned.0, a.1 + turned.1);
                }
            }
            size *= 2;
        }
        for k in 0..=N / 2 {
            let (a, b) = (z[k], z[(N - k) % N]);
            let (even, odd) = (((a.0 + b.0) * 0.5, (a.1 - b.1) * 0.5), ((a.1 + b.1) * 0.5, (b.0 - a.0) * 0.5));
            let t = self.turns[k];
            let turned = (odd.0 * t.0 - odd.1 * t.1, odd.0 * t.1 + odd.1 * t.0);
            out[k] = (even.0 + turned.0).powi(2) + (even.1 + turned.1).powi(2);
            out[N - k] = (even.0 - turned.0).powi(2) + (turned.1 - even.1).powi(2);
        }
    }

    /// Rows of MELS, one per 10 ms.
    pub fn compute(&self, samples: &[f32]) -> Vec<f32> {
        let frames = (samples.len() + SHIFT / 2) / SHIFT;
        let mut out = vec![0f32; frames * MELS];
        let target = Out::new(&mut out);
        let last = samples.len() as isize - 1;
        pool().run(frames.div_ceil(16), &|task| {
            for frame in task * 16..((task + 1) * 16).min(frames) {
                let start = (SHIFT * frame + SHIFT / 2) as isize - (WINDOW / 2) as isize;
                let mut x = [0f32; FFT];
                for (i, x) in x.iter_mut().enumerate().take(WINDOW) {
                    let mut at = start + i as isize;
                    while at < 0 || at > last { at = if at < 0 { -at - 1 } else { 2 * last + 1 - at }; }
                    *x = samples[at as usize];
                }
                for i in (1..WINDOW).rev() { x[i] -= 0.97 * x[i - 1]; }
                x[0] -= 0.97 * x[0];
                for (x, w) in x.iter_mut().zip(&self.window) { *x *= w; }
                let mut power = [0f32; FFT / 2 + 1];
                self.power(&x, &mut power);
                let row = unsafe { target.slice(frame * MELS, MELS) };
                for (y, (first, weights)) in row.iter_mut().zip(&self.filters) {
                    *y = power[*first..].iter().zip(weights).map(|(p, w)| p * w).sum::<f32>().max(f32::EPSILON).ln();
                }
            }
        });
        for m in 0..MELS {
            let column = || out.iter().skip(m).step_by(MELS);
            let mean = column().map(|x| *x as f64).sum::<f64>() / frames as f64;
            let spread = (column().map(|x| (*x as f64 - mean).powi(2)).sum::<f64>() / frames as f64).sqrt();
            let (mean, by) = (mean as f32, 1.0 / (spread as f32 + 1e-5));
            out.iter_mut().skip(m).step_by(MELS).for_each(|x| *x = (*x - mean) * by);
        }
        out
    }
}
