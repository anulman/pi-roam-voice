//! Pi Roam's speech server. `pi-speech --help` says how to run it, README.md what it serves.

mod api;
mod listen;
mod models;
mod rooms;
mod segmenter;
#[cfg(test)]
mod segmenter_tests;
mod socket;
mod speech;
mod stream;
mod text;
mod vad;

use anyhow::{bail, ensure, Context, Result};
use axum::serve::ListenerExt;
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;

const HELP: &str = "\
pi-speech: speech to text (Parakeet) and text to speech (Supertonic) on this machine

  pi-speech serve --data <folder>    serve; the models live in <folder>
      --download                     download missing models at once (else on POST /models/download)
      --with-parent                  stop when standard input closes (the process that started it is gone)
  pi-speech download --data <folder> download the models and exit
  pi-speech check --data <folder>    say a sentence, hear it back, and exit (0: it works)
  pi-speech --version

Environment: VOICE_TOKEN (required to serve: the bearer token), HOST (127.0.0.1), PORT (8000; 0: a free one),
VOICE_IDLE_S (600: unload the models after that long without a connection or request), and those in README.md.
Once it listens it prints one line, {\"listening\": <port>}.";

fn main() {
    if let Err(error) = run() {
        eprintln!("pi-speech: {error:#}");
        std::process::exit(1);
    }
}

fn run() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let command = args.next().unwrap_or_default();
    let (mut data, mut download, mut parent) = (None, false, false);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--data" => data = args.next().map(PathBuf::from),
            "--download" => download = true,
            "--with-parent" => parent = true,
            other => bail!("unknown option {other}; see pi-speech --help"),
        }
    }
    let models = || -> Result<Arc<models::Models>> { Ok(Arc::new(models::Models::new(data.context("--data <folder> is missing")?))) };
    match command.as_str() {
        "serve" => serve(models()?, download, parent),
        "download" => fetch(&models()?),
        "check" => check(models()?.as_ref()),
        "--version" | "-V" => {
            println!("pi-speech {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        "--help" | "-h" => {
            println!("{HELP}");
            Ok(())
        }
        "" => bail!("a command is missing\n\n{HELP}"),
        other => bail!("unknown command {other}\n\n{HELP}"),
    }
}

fn serve(models: Arc<models::Models>, download: bool, parent: bool) -> Result<()> {
    let token = std::env::var("VOICE_TOKEN").unwrap_or_default();
    ensure!(!token.is_empty(), "VOICE_TOKEN is missing");
    let host: IpAddr = std::env::var("HOST").unwrap_or_else(|_| "127.0.0.1".into()).parse().context("HOST")?;
    let port: u16 = std::env::var("PORT").unwrap_or_else(|_| "8000".into()).parse().context("PORT")?;
    if parent {
        std::thread::spawn(|| {
            // Nothing is ever sent: a read ends when the other side is gone.
            let _ = std::io::stdin().read_to_end(&mut vec![]);
            std::process::exit(0);
        });
    }
    if download {
        models.download();
    }
    tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?.block_on(async {
        let listener = tokio::net::TcpListener::bind(SocketAddr::new(host, port)).await.context("listening")?;
        let port = listener.local_addr()?.port();
        let speech = speech::Speech::new(models);
        tokio::spawn(speech.clone().watch());
        let app = Arc::new(api::App { token, speech, hub: rooms::Hub::new() });
        println!("{}", serde_json::json!({ "listening": port }));
        std::io::stdout().flush()?;
        // Small frames go out at once.
        axum::serve(listener.tap_io(|stream| drop(stream.set_nodelay(true))), api::router(app)).await?;
        Ok(())
    })
}

fn fetch(models: &Arc<models::Models>) -> Result<()> {
    models.download();
    loop {
        let report = models.report();
        let percent = report["done"].as_u64().unwrap_or(0) * 100 / report["total"].as_u64().unwrap_or(1).max(1);
        eprint!("\r{percent}% ");
        match report["state"].as_str() {
            Some("ready") => {
                eprintln!("\nready");
                return Ok(());
            }
            Some("failed") => bail!("{}", report["error"].as_str().unwrap_or("the download failed")),
            _ => std::thread::sleep(std::time::Duration::from_millis(500)),
        }
    }
}

/// The smoke test CI runs on every system: speech that is heard back as what was said.
fn check(models: &models::Models) -> Result<()> {
    ensure!(models.ready(), "the models are missing: run pi-speech download first");
    let clock = std::time::Instant::now();
    let tts = speech_engine::load_tts(&models.dir)?;
    let stt = speech_engine::load_stt(&models.dir)?;
    println!("loaded in {} ms", clock.elapsed().as_millis());
    let said = "The build failed because the lock file is out of date.";
    let sentence = speech_engine::Sentence { text: said, voice: "F1", speed: 1.05, language: "en", seed: Some(1) };
    let mut audio = vec![];
    let clock = std::time::Instant::now();
    tts.say(&sentence, &false.into(), &mut |chunk| audio.extend_from_slice(chunk))?;
    println!("said {:.2} s of speech in {} ms", audio.len() as f32 / speech_engine::SAMPLE_RATE as f32, clock.elapsed().as_millis());
    let step = speech_engine::SAMPLE_RATE as f64 / segmenter::RATE as f64;
    let mono: Vec<f32> = (0..(audio.len() as f64 / step) as usize).map(|n| audio[(n as f64 * step) as usize]).collect();
    let clock = std::time::Instant::now();
    let heard = stt.transcribe(&mono, &false.into())?.context("no text")?;
    println!("heard {heard:?} in {} ms", clock.elapsed().as_millis());
    let words = |text: &str| text.to_lowercase().chars().filter(|c| c.is_alphanumeric() || *c == ' ').collect::<String>();
    ensure!(words(&heard) == words(said), "heard something else than was said: {said:?}");
    println!("ok");
    Ok(())
}
