//! The stand-in engines: sherpa-onnx (ONNX Runtime linked in), until the fast ones replace it.

use super::{ModelFile, Sentence, Sink, Stt, Tts, LANGUAGES, VOICES};
use anyhow::{anyhow, ensure, Context, Result};
use sherpa_onnx::*;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

pub const MODELS: &[ModelFile] = &[
    ModelFile { path: "supertonic3/onnx/duration_predictor.onnx", size: 3700147, sha256: "c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db",
        url: "https://huggingface.co/Supertone/supertonic-3/resolve/3cadd1ee6394adea1bd021217a0e650ede09a323/onnx/duration_predictor.onnx" },
    ModelFile { path: "supertonic3/onnx/text_encoder.onnx", size: 36416150, sha256: "c7befd5ea8c3119769e8a6c1486c4edc6a3bc8365c67621c881bbb774b9902ff",
        url: "https://huggingface.co/Supertone/supertonic-3/resolve/3cadd1ee6394adea1bd021217a0e650ede09a323/onnx/text_encoder.onnx" },
    ModelFile { path: "supertonic3/onnx/tts.json", size: 8253, sha256: "42078d3aef1cd43ab43021f3c54f47d2d75ceb4e75f627f118890128b06a0d09",
        url: "https://huggingface.co/Supertone/supertonic-3/resolve/3cadd1ee6394adea1bd021217a0e650ede09a323/onnx/tts.json" },
    ModelFile { path: "supertonic3/onnx/unicode_indexer.json", size: 277676, sha256: "9bf7346e43883a81f8645c81224f786d43c5b57f3641f6e7671a7d6c493cb24f",
        url: "https://huggingface.co/Supertone/supertonic-3/resolve/3cadd1ee6394adea1bd021217a0e650ede09a323/onnx/unicode_indexer.json" },
    ModelFile { path: "supertonic3/onnx/vector_estimator.onnx", size: 256534781, sha256: "883ac868ea0275ef0e991524dc64f16b3c0376efd7c320af6b53f5b780d7c61c",
        url: "https://huggingface.co/Supertone/supertonic-3/resolve/3cadd1ee6394adea1bd021217a0e650ede09a323/onnx/vector_estimator.onnx" },
    ModelFile { path: "supertonic3/onnx/vocoder.onnx", size: 101424195, sha256: "085de76dd8e8d5836d6ca66826601f615939218f90e519f70ee8a36ed2a4c4ba",
        url: "https://huggingface.co/Supertone/supertonic-3/resolve/3cadd1ee6394adea1bd021217a0e650ede09a323/onnx/vocoder.onnx" },
    ModelFile { path: "supertonic3/voice_styles/F1.json", size: 292046, sha256: "bbdec6ee00231c2c742ad05483df5334cab3b52fda3ba38e6a07059c4563dbc2",
        url: "https://huggingface.co/Supertone/supertonic-3/resolve/3cadd1ee6394adea1bd021217a0e650ede09a323/voice_styles/F1.json" },
    ModelFile { path: "supertonic3/voice_styles/F2.json", size: 292423, sha256: "7c722c6a72707b1a77f035d67f0d1351ba187738e06f7683e8c72b1df3477fc6",
        url: "https://huggingface.co/Supertone/supertonic-3/resolve/3cadd1ee6394adea1bd021217a0e650ede09a323/voice_styles/F2.json" },
    ModelFile { path: "supertonic3/voice_styles/F3.json", size: 290794, sha256: "12f6ef2573baa2defa1128069cb59f203e3ab67c92af77b42df8a0e3a2f7c6ab",
        url: "https://huggingface.co/Supertone/supertonic-3/resolve/3cadd1ee6394adea1bd021217a0e650ede09a323/voice_styles/F3.json" },
    ModelFile { path: "supertonic3/voice_styles/F4.json", size: 291808, sha256: "c2fa764c1225a76dfc3e2c73e8aa4f70d9ee48793860eb34c295fff01c2e032b",
        url: "https://huggingface.co/Supertone/supertonic-3/resolve/3cadd1ee6394adea1bd021217a0e650ede09a323/voice_styles/F4.json" },
    ModelFile { path: "supertonic3/voice_styles/F5.json", size: 291479, sha256: "45966e73316415626cf41a7d1c6f3b4c70dbc1ba2bee5c1978ef0ce33244fc8d",
        url: "https://huggingface.co/Supertone/supertonic-3/resolve/3cadd1ee6394adea1bd021217a0e650ede09a323/voice_styles/F5.json" },
    ModelFile { path: "supertonic3/voice_styles/M1.json", size: 291748, sha256: "e35604687f5d23694b8e91593a93eec0e4eca6c0b02bb8ed69139ab2ea6b0a5b",
        url: "https://huggingface.co/Supertone/supertonic-3/resolve/3cadd1ee6394adea1bd021217a0e650ede09a323/voice_styles/M1.json" },
    ModelFile { path: "supertonic3/voice_styles/M2.json", size: 292055, sha256: "b76cbf62bac707c710cf0ae5aba5e31eea1a6339a9734bfae33ab98499534a50",
        url: "https://huggingface.co/Supertone/supertonic-3/resolve/3cadd1ee6394adea1bd021217a0e650ede09a323/voice_styles/M2.json" },
    ModelFile { path: "supertonic3/voice_styles/M3.json", size: 290198, sha256: "ea1ac35ccb91b0d7ecad533a2fbd0eec10c91513d8951e3b25fbba99954e159b",
        url: "https://huggingface.co/Supertone/supertonic-3/resolve/3cadd1ee6394adea1bd021217a0e650ede09a323/voice_styles/M3.json" },
    ModelFile { path: "supertonic3/voice_styles/M4.json", size: 291522, sha256: "ca8eefad4fcd989c9379032ff3e50738adc547eeb5e221b82593a6d7b3bac303",
        url: "https://huggingface.co/Supertone/supertonic-3/resolve/3cadd1ee6394adea1bd021217a0e650ede09a323/voice_styles/M4.json" },
    ModelFile { path: "supertonic3/voice_styles/M5.json", size: 291469, sha256: "dd22b92740314321f8ae11c5e87f8dd60d060f15dd3a632b5adf77f471f77af2",
        url: "https://huggingface.co/Supertone/supertonic-3/resolve/3cadd1ee6394adea1bd021217a0e650ede09a323/voice_styles/M5.json" },
    ModelFile { path: "parakeet/decoder.int8.onnx", size: 11845275, sha256: "179e50c43d1a9de79c8a24149a2f9bac6eb5981823f2a2ed88d655b24248db4e",
        url: "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/2bda32ec70b097a55adaa07d9a7173915b43cc78/decoder.int8.onnx" },
    ModelFile { path: "parakeet/encoder.int8.onnx", size: 652184281, sha256: "acfc2b4456377e15d04f0243af540b7fe7c992f8d898d751cf134c3a55fd2247",
        url: "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/2bda32ec70b097a55adaa07d9a7173915b43cc78/encoder.int8.onnx" },
    ModelFile { path: "parakeet/joiner.int8.onnx", size: 6355277, sha256: "3164c13fc2821009440d20fcb5fdc78bff28b4db2f8d0f0b329101719c0948b3",
        url: "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/2bda32ec70b097a55adaa07d9a7173915b43cc78/joiner.int8.onnx" },
    ModelFile { path: "parakeet/tokens.txt", size: 93939, sha256: "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d",
        url: "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/2bda32ec70b097a55adaa07d9a7173915b43cc78/tokens.txt" },
];

fn text(path: std::path::PathBuf) -> Option<String> {
    Some(path.to_string_lossy().into_owned())
}

/// Writes `bytes` to `path` unless a file of that size is there (files sherpa wants in its own format).
fn derive(path: &Path, bytes: Vec<u8>) -> Result<()> {
    if fs::metadata(path).map(|m| m.len()).ok() != Some(bytes.len() as u64) {
        let part = path.with_extension("part");
        fs::write(&part, bytes)?;
        fs::rename(part, path)?;
    }
    Ok(())
}

/// ONNX Runtime's threads must not spin: sherpa opens a pool per model, and they fight for the same cores.
fn provider(dir: &Path) -> Result<Option<String>> {
    let path = dir.join("onnxruntime.cfg");
    derive(&path, b"SessionConfig.session.intra_op.allow_spinning=0\nSessionConfig.session.inter_op.allow_spinning=0\n".to_vec())?;
    Ok(Some(format!("cpu:{}", path.display())))
}

fn flatten(value: &serde_json::Value, out: &mut Vec<u8>) {
    match value {
        serde_json::Value::Array(items) => items.iter().for_each(|item| flatten(item, out)),
        other => out.extend((other.as_f64().unwrap_or(0.0) as f32).to_le_bytes()),
    }
}

struct Supertonic(OfflineTts);

pub fn load_tts(dir: &Path) -> Result<Box<dyn Tts>> {
    let base = dir.join("supertonic3");
    let json = |p: &str| -> Result<serde_json::Value> { Ok(serde_json::from_slice(&fs::read(base.join(p)).with_context(|| p.to_string())?)?) };
    let indexer = json("onnx/unicode_indexer.json")?;
    let indexer = indexer.as_array().context("unicode_indexer.json")?;
    derive(&base.join("unicode_indexer.bin"), indexer.iter().flat_map(|v| (v.as_i64().unwrap_or(-1) as i32).to_le_bytes()).collect())?;
    let (mut ttl, mut dp) = (vec![], vec![]);
    for (voice, _) in VOICES {
        let style = json(&format!("voice_styles/{voice}.json"))?;
        flatten(&style["style_ttl"]["data"], &mut ttl);
        flatten(&style["style_dp"]["data"], &mut dp);
    }
    let count = VOICES.len() as i64;
    let mut bin: Vec<u8> = [count, 50, 256, count, 8, 16].iter().flat_map(|v| v.to_le_bytes()).collect();
    bin.extend(ttl);
    bin.extend(dp);
    derive(&base.join("voice.bin"), bin)?;

    let onnx = |name: &str| text(base.join("onnx").join(format!("{name}.onnx")));
    let mut config = OfflineTtsConfig::default();
    let model = &mut config.model.supertonic;
    model.duration_predictor = onnx("duration_predictor");
    model.text_encoder = onnx("text_encoder");
    model.vector_estimator = onnx("vector_estimator");
    model.vocoder = onnx("vocoder");
    model.tts_json = text(base.join("onnx/tts.json"));
    model.unicode_indexer = text(base.join("unicode_indexer.bin"));
    model.voice_style = text(base.join("voice.bin"));
    config.model.num_threads = std::thread::available_parallelism().map_or(4, |n| n.get().clamp(1, 8)) as i32;
    config.model.provider = provider(dir)?;
    let tts = Supertonic(OfflineTts::create(&config).ok_or_else(|| anyhow!("Supertonic did not load"))?);
    tts.say(&Sentence { text: "Ready.", voice: VOICES[0].0, speed: 1.05, language: "en", seed: None }, &AtomicBool::new(false), &mut |_| {})?;
    Ok(Box::new(tts))
}

impl Tts for Supertonic {
    fn say(&self, sentence: &Sentence, stop: &AtomicBool, sink: Sink) -> Result<()> {
        if stop.load(Ordering::Relaxed) {
            return Ok(());
        }
        let sid = VOICES.iter().position(|(id, _)| *id == sentence.voice).context("unknown voice")?;
        ensure!(LANGUAGES.iter().any(|(code, _)| *code == sentence.language), "unknown language");
        let mut extra = std::collections::HashMap::from([
            ("lang".to_string(), serde_json::json!(sentence.language)),
            ("max_len".to_string(), serde_json::json!(1_000_000)), // never split a sentence again
        ]);
        if let Some(seed) = sentence.seed {
            extra.insert("seed".into(), serde_json::json!(seed as i32));
        }
        let config = GenerationConfig { speed: sentence.speed, num_steps: 5, sid: sid as i32, extra: Some(extra), ..Default::default() };
        let audio = self.0.generate_with_config(sentence.text, &config, None::<fn(&[f32], f32) -> bool>).context("synthesis failed")?;
        if !stop.load(Ordering::Relaxed) {
            sink(audio.samples());
        }
        Ok(())
    }
}

struct Parakeet(OfflineRecognizer);

pub fn load_stt(dir: &Path) -> Result<Box<dyn Stt>> {
    let file = |name: &str| text(dir.join("parakeet").join(name));
    let mut config = OfflineRecognizerConfig::default();
    let model = &mut config.model_config;
    model.transducer.encoder = file("encoder.int8.onnx");
    model.transducer.decoder = file("decoder.int8.onnx");
    model.transducer.joiner = file("joiner.int8.onnx");
    model.tokens = file("tokens.txt");
    model.num_threads = 4;
    model.model_type = Some("nemo_transducer".into());
    let stt = Parakeet(OfflineRecognizer::create(&config).ok_or_else(|| anyhow!("Parakeet did not load"))?);
    stt.transcribe(&vec![0.0; 16_000], &AtomicBool::new(false))?;
    Ok(Box::new(stt))
}

impl Stt for Parakeet {
    fn transcribe(&self, samples: &[f32], stop: &AtomicBool) -> Result<Option<String>> {
        if stop.load(Ordering::Relaxed) {
            return Ok(None);
        }
        let stream = self.0.create_stream();
        stream.accept_waveform(16_000, samples);
        self.0.decode(&stream);
        Ok(Some(stream.get_result().context("no result")?.text.trim().to_string()))
    }
}
