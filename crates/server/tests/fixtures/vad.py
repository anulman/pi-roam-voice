"""Writes the detector's weights and what the Python service made of a recording, in its image:
docker run --rm -v $PWD/crates/server:/s -v <folder of extra .npy recordings>:/more:ro <image> python /s/tests/fixtures/vad.py
"""
import json, os, sys
import numpy as np, onnx, onnxruntime as ort
from onnx import numpy_helper
sys.path.insert(0, "/app"); os.environ.setdefault("VOICE_TOKEN", "x"); os.environ["VOICE_ENGINES"] = "supertonic"
M = "/models/silero_vad.onnx"
graph = onnx.load(M).graph
with open("/s/assets/silero.bin", "wb") as f:
    for w in graph.initializer:
        f.write(numpy_helper.to_array(w).astype("<f4").tobytes())
print({w.name: list(w.dims) for w in graph.initializer})
from engines import Supertonic
from segmenter import Segmenter
from test_segmenter import config, resample
np.random.seed(3); rng = np.random.default_rng(3)
tts = Supertonic()
say = lambda t, v: resample(tts.sentence(t, v, 1.05, "en"), tts.sample_rate)
parts = [np.zeros(8000), say("Okay.", "F1") * .05, say("Open the settings page.", "M1"), np.zeros(5000), say("Wait, use the other one.", "F3"), np.zeros(15000), rng.normal(0, .02, 9000), say("No.", "M4") * .4, np.zeros(20000)]
audio = np.concatenate(parts); audio = audio + rng.normal(0, .0008, len(audio))
pcm = (np.clip(audio, -1, 1) * 32767).astype("<i2"); pcm.tofile("/s/tests/fixtures/speech.pcm")
session = ort.InferenceSession(M)
def probabilities(x):
    h = c = np.zeros((2, 1, 64), np.float32); out = []
    for at in range(0, len(x) - 511, 512):
        p, h, c = session.run(None, {"x": x[None, at:at + 512], "h": h, "c": c}); out.append(float(p[0, 0]))
    return out
def segments(x, preroll, silence, change=None):
    s = Segmenter(config(), preroll)
    if silence: s.set_silence(silence)
    out, events = [], []
    for at in range(0, len(x), 1600):
        if change and at >= change[0]: s.set_silence(change[1]); change = None
        for e, u in s.accept(x[at:at + 1600]):
            events.append([e == "speech_end", at // 1600])
            if u is not None: out.append([len(u), round(float(np.abs(u).astype(np.float64).sum()), 3)])
    return {"preroll": preroll, "silence": silence, "events": events, "utterances": out}
def cases(x):
    return [segments(x, p, s) for p in (0, 100, 750) for s in (None, .3, .55, 1.3)]
x = pcm.astype(np.float32) / 32768
json.dump({"probabilities": probabilities(x), "cases": cases(x)}, open("/s/tests/fixtures/speech.json", "w"))
print(len(x) / 16000, "s", [c["utterances"] for c in cases(x)][:4])
if os.path.isdir("/more"):  # not kept in the repository: a longer comparison
    # Every recording again in one stream, twice over 30 s without a pause (the detector's limit), and noise alone.
    files = sorted(f for f in os.listdir("/more") if f.endswith(".npy"))[:60]
    clips = [np.load(f"/more/{f}").astype(np.float32).reshape(-1) for f in files]
    mix = [np.concatenate([np.concatenate([c, np.zeros(int(rng.uniform(.1, 1.6) * 16000), np.float32)]) for c in clips]),
           np.concatenate([c for c in clips if len(c)])[: 70 * 16000], rng.normal(0, .05, 480000).astype(np.float32)]
    out = []
    for i, m in enumerate(mix):
        m = (np.clip(m, -1, 1) * 32767).astype("<i2"); m.tofile(f"/s/tests/fixtures/more-{i}.pcm"); y = m.astype(np.float32) / 32768
        out.append({"probabilities": probabilities(y), "cases": cases(y)}); print(len(y) / 16000, "s", len(out[-1]["cases"][0]["utterances"]), "utterances")
    json.dump(out, open("/s/tests/fixtures/more.json", "w"))
