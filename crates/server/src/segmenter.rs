//! Speech segmentation: Silero VAD (sherpa-onnx) plus a pre-roll, so quiet first words survive.
//!
//! sherpa starts a segment 2 windows + min speech before the window in which it detects speech and drops older audio, so
//! a first word too quiet or short to trigger it is lost. The segmenter keeps recent audio and starts the utterance
//! `preroll` before the detection, never reaching back into the previous utterance.
//!
//! If a client stops sending mid-utterance, the server calls `flush` once `stalled`, so the utterance still ends on time.
//!
//! **Looking ahead.** An utterance ends a whole pause (0.8 s) after the last word, and what it holds is known long
//! before: sherpa cuts it at a point fixed by where the silence began. A second detector with a pause of `PROBE`
//! windows finds that point early, and `Event::Pause` carries the utterance as it will be if nobody speaks on. The
//! server decodes it at once and uses the text only if the utterance's samples turn out equal.
//!
//! The end-of-speech pause changes per connection with `set_silence`: sherpa's detector can't be reconfigured, so a new
//! one is made at the next point outside an utterance; sample indices go on through `base`.

use anyhow::{Context, Result};
use sherpa_onnx::{SileroVadModelConfig, VadModelConfig, VoiceActivityDetector};
use std::path::Path;

pub const RATE: usize = 16_000;
const WINDOW: usize = 512;
pub const MIN_SILENCE: f32 = 0.3;
pub const MAX_SILENCE: f32 = 2.0;
const STALL_MARGIN: f32 = 0.3;
/// The probe's pause in windows (0.192 s, below `MIN_SILENCE`), and its min speech: it is ready again after a word.
const PROBE: usize = 6;
const PROBE_SPEECH: f32 = 0.01;

#[derive(Debug, PartialEq)]
pub enum Event {
    Start,
    /// A pause began: the utterance, should it end here.
    Pause(Vec<f32>),
    /// The speaker went on after a pause.
    Resume,
    End(Vec<f32>),
}

#[derive(Clone)]
pub struct Settings {
    pub model: String,
    pub threshold: f32,
    pub silence: f32,
    pub min_speech: f32,
    pub preroll_ms: f32,
}

impl Settings {
    pub fn new(model: &Path) -> Self {
        Settings { model: model.to_string_lossy().into_owned(), threshold: 0.5, silence: 0.8, min_speech: 0.15, preroll_ms: 750.0 }
    }

    fn detector(&self, silence: f32, min_speech: f32) -> Result<VoiceActivityDetector> {
        let config = VadModelConfig {
            silero_vad: SileroVadModelConfig {
                model: Some(self.model.clone()),
                threshold: self.threshold,
                min_silence_duration: silence,
                min_speech_duration: min_speech,
                window_size: WINDOW as i32,
                max_speech_duration: 30.0,
            },
            sample_rate: RATE as i32,
            num_threads: 1,
            ..Default::default()
        };
        VoiceActivityDetector::create(&config, 60.0).context("the voice activity detector did not load")
    }

    /// Samples of `seconds`, rounded as sherpa does.
    fn samples(seconds: f32) -> usize {
        (RATE as f32 * seconds) as usize
    }
}

/// The recent audio when speech was detected.
struct Snapshot {
    detected: usize,
    start: usize,
    audio: Vec<f32>,
}

/// The utterance in progress.
struct Current {
    /// Index of `audio`'s first sample.
    begin: usize,
    audio: Vec<f32>,
    /// Where the finished utterance will start.
    cut: usize,
}

pub struct Segmenter {
    settings: Settings,
    preroll: usize,
    vad: VoiceActivityDetector,
    probe: VoiceActivityDetector,
    /// History kept: the pre-roll and sherpa's own look-back.
    keep: usize,
    next_silence: Option<f32>,
    /// Utterances started so far, never reset: tells a stale interim from a current one.
    pub utterances: u64,
    /// Index of the detectors' sample 0.
    base: usize,
    pending: Vec<f32>,
    history: Vec<f32>,
    history_start: usize,
    /// Samples given to the detectors since the last reset.
    fed: usize,
    pub speaking: bool,
    snapshot: Option<Snapshot>,
    previous_end: usize,
    current: Option<Current>,
    /// Samples fed since speech was detected.
    pub since_start: usize,
}

impl Segmenter {
    pub fn new(settings: Settings) -> Result<Self> {
        let preroll = (RATE as f32 * settings.preroll_ms.max(0.0) / 1000.0) as usize;
        Ok(Segmenter {
            vad: settings.detector(settings.silence, settings.min_speech)?,
            probe: settings.detector((PROBE * WINDOW) as f32 / RATE as f32, PROBE_SPEECH)?,
            keep: preroll + RATE,
            preroll,
            settings,
            next_silence: None,
            utterances: 0,
            base: 0,
            pending: vec![],
            history: vec![],
            history_start: 0,
            fed: 0,
            speaking: false,
            snapshot: None,
            previous_end: 0,
            current: None,
            since_start: 0,
        })
    }

    pub fn silence(&self) -> f32 {
        self.settings.silence
    }

    /// The pause that ends an utterance, `MIN_SILENCE` to `MAX_SILENCE` (checked by the caller), from the next one on.
    pub fn set_silence(&mut self, seconds: f32) {
        self.next_silence = Some(seconds);
    }

    /// What `silence` will be: the pending change, or the current value.
    pub fn next_silence(&self) -> f32 {
        self.next_silence.unwrap_or(self.settings.silence)
    }

    pub fn reset(&mut self) {
        self.vad.reset();
        self.probe.reset();
        self.base = 0;
        self.pending.clear();
        self.history.clear();
        self.history_start = 0;
        self.fed = 0;
        self.speaking = false;
        self.snapshot = None;
        self.previous_end = 0;
        self.current = None;
        self.since_start = 0;
    }

    /// The utterance so far, from as early as it may start; `None` outside one.
    pub fn partial(&self) -> Option<&[f32]> {
        self.current.as_ref().map(|current| &current.audio[..])
    }

    /// Mid-utterance, and no audio for longer than the pause.
    pub fn stalled(&self, idle: f32) -> bool {
        self.speaking && idle > self.settings.silence + STALL_MARGIN
    }

    /// Ends the utterance as if silence had arrived, for clients that stop sending in the middle of one.
    pub fn flush(&mut self) -> Vec<Event> {
        let mut events = vec![];
        let step = vec![0.0; RATE / 10];
        // Silero's probability decays over a few windows, then the pause must pass: at most the pause + 1 s.
        for _ in 0..((self.settings.silence + 1.0) * 10.0) as usize {
            events.extend(self.accept(&step));
            if !self.speaking {
                break;
            }
        }
        events
    }

    /// Feeds 16 kHz audio of any length.
    pub fn accept(&mut self, samples: &[f32]) -> Vec<Event> {
        let mut events = vec![];
        self.pending.extend_from_slice(samples);
        let pending = std::mem::take(&mut self.pending);
        let mut windows = pending.chunks_exact(WINDOW);
        for window in &mut windows {
            self.window(window, &mut events);
        }
        self.pending = windows.remainder().to_vec();
        events
    }

    fn window(&mut self, window: &[f32], events: &mut Vec<Event>) {
        if !self.speaking {
            self.apply_silence();
        }
        let probing = self.probe.detected();
        self.vad.accept_waveform(window);
        self.probe.accept_waveform(window);
        while !self.probe.is_empty() {
            self.probe.pop();
        }
        self.fed += WINDOW;
        self.history.extend_from_slice(window);
        if self.history.len() > self.keep {
            let drop = self.history.len() - self.keep;
            self.history.drain(..drop);
            self.history_start += drop;
        }
        if let (true, Some(current)) = (self.speaking, &mut self.current) {
            current.audio.extend_from_slice(window);
            self.since_start += WINDOW;
        }
        if self.vad.detected() && !self.speaking {
            self.start();
            events.push(Event::Start);
        }
        while let Some(segment) = self.vad.front() {
            let start = self.base + segment.start() as usize;
            let audio = segment.samples().to_vec();
            self.vad.pop();
            self.speaking = false;
            self.current = None;
            let end = start + audio.len();
            events.push(Event::End(self.extend(start, audio)));
            self.previous_end = end;
        }
        match (self.speaking, probing, self.probe.detected()) {
            (true, true, false) => events.extend(self.ahead().map(Event::Pause)),
            (true, false, true) => events.push(Event::Resume),
            _ => {}
        }
    }

    fn apply_silence(&mut self) {
        let Some(silence) = self.next_silence.take() else { return };
        // As the first detector was made from the same settings, this one is too; should it fail, the old one stays.
        if let Ok(vad) = self.settings.detector(silence, self.settings.min_speech) {
            self.settings.silence = silence;
            self.vad = vad;
            self.probe.reset();
            self.base = self.fed;
        }
    }

    fn start(&mut self) {
        self.speaking = true;
        self.utterances += 1;
        self.since_start = 0;
        let own = 2 * WINDOW + Settings::samples(self.settings.min_speech); // sherpa's look-back
        let floor = self.history_start.max(self.previous_end);
        let begin = self.fed.saturating_sub(self.preroll + own).max(floor);
        // Where sherpa starts, and where `extend` will move it.
        let sherpa = self.fed.saturating_sub(own).max(self.previous_end).max(self.base);
        let cut = if self.preroll == 0 { sherpa } else { self.fed.saturating_sub(self.preroll).max(floor).min(sherpa) };
        self.current = Some(Current { begin, audio: self.history[begin - self.history_start..].to_vec(), cut });
        self.snapshot = Some(Snapshot { detected: self.fed, start: self.history_start, audio: self.history.clone() });
    }

    /// The utterance if the silence that just reached the probe's pause goes on to the end-of-speech pause.
    fn ahead(&self) -> Option<Vec<f32>> {
        let current = self.current.as_ref()?;
        let pause = Settings::samples(self.settings.silence);
        // sherpa ends it at the first window that completes the pause, and cuts exactly the pause off.
        let end = (self.fed - PROBE * WINDOW + pause.div_ceil(WINDOW) * WINDOW).checked_sub(pause)?;
        current.audio.get(current.cut.checked_sub(current.begin)?..end.checked_sub(current.begin)?).map(<[f32]>::to_vec)
    }

    fn extend(&mut self, start: usize, audio: Vec<f32>) -> Vec<f32> {
        let Some(snapshot) = self.snapshot.take() else { return audio };
        if self.preroll == 0 || start < snapshot.start || start > snapshot.start + snapshot.audio.len() {
            return audio; // no pre-roll, or a continuation after sherpa split a long utterance
        }
        let begin = snapshot.detected.saturating_sub(self.preroll).max(snapshot.start).max(self.previous_end);
        if begin >= start {
            return audio;
        }
        let mut out = snapshot.audio[begin - snapshot.start..start - snapshot.start].to_vec();
        out.extend(audio);
        out
    }
}
