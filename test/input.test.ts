import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { VoiceEngine } from "../voice/engine.ts";

it("streams the replacement microphone after switching to headphones", (t) => start(t, false));
it("prepares shared playback in the tap and attaches only after the microphone opens", (t) => start(t, true));

async function start(t: TestContext, shared: boolean) {
	function install(target: object, key: string, value: unknown) {
		const original = Object.getOwnPropertyDescriptor(target, key);
		Object.defineProperty(target, key, { configurable: true, value });
		t.after(() => {
			if (original) Object.defineProperty(target, key, original);
			else Reflect.deleteProperty(target, key);
		});
	}
	const events: string[] = [];
	const tracks: Array<{ readyState: string; muted: boolean }> = [];
	const devices = Object.assign(new EventTarget(), {
		enumerateDevices: async () => [{ kind: "audiooutput", deviceId: "default", label: "Headphones" }],
		getUserMedia: async () => {
			events.push("mic");
			const track = Object.assign(new EventTarget(), {
				readyState: "live",
				enabled: true,
				muted: false,
				applyConstraints: async () => {},
				getSettings: () => ({}),
				stop() {
					this.readyState = "ended";
				},
			});
			tracks.push(track);
			return { getAudioTracks: () => [track], getTracks: () => [track] };
		},
	});
	install(navigator, "mediaDevices", devices);
	const page = Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible" });
	install(globalThis, "window", page);
	install(globalThis, "document", page);
	install(globalThis, "addEventListener", page.addEventListener.bind(page));
	install(globalThis, "removeEventListener", page.removeEventListener.bind(page));
	install(globalThis, "location", { origin: "https://example.invalid" });
	const node = () => ({ connect() {}, disconnect() {}, gain: { value: 1 } });
	const input = { ...node(), onaudioprocess: (_event: unknown) => {} };
	let first = true;
	install(
		globalThis,
		"AudioContext",
		class {
			state = "running";
			sampleRate = 48000;
			createMediaStreamSource = node;
			createGain = node;
			createScriptProcessor() {
				if (!first) return node();
				first = false;
				return input;
			}
			async resume() {}
			async close() {}
		},
	);
	let frames = 0;
	install(
		globalThis,
		"WebSocket",
		class {
			static OPEN = 1;
			readyState = 1;
			send(data: unknown) {
				if (data instanceof Int16Array) frames++;
			}
			close() {}
		},
	);
	const engine = new VoiceEngine(
		{ address: async () => "/room" },
		() => undefined,
		() => ({ voice: "", speed: 1 }),
		() => {},
		() => false,
	);
	if (shared)
		engine.setOutputParticipant({
			begin() {
				events.push("prepare");
				return {
					attach() {
						events.push("attach");
					},
					beforeResume: () => true,
					cancel() {
						events.push("cancel");
					},
				};
			},
		});
	try {
		const started = engine.start({ duplex: true, trusted: true });
		assert.deepEqual(events, shared ? ["prepare", "mic"] : ["mic"]);
		await started;
		await setImmediate();
		assert.deepEqual(events, shared ? ["prepare", "mic", "attach", "mic"] : ["mic", "mic"]);
		assert.deepEqual(
			tracks.map((t) => t.readyState),
			["ended", "live"],
		);
		const process = () =>
			input.onaudioprocess({ inputBuffer: { sampleRate: 48000, getChannelData: () => new Float32Array(1024) } });
		process();
		assert.equal(frames, 1);
		tracks[1]!.muted = true;
		process();
		assert.equal(frames, 1);
	} finally {
		engine.stop();
	}
}
