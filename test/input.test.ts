import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { VoiceEngine } from "../voice/engine.ts";
import { createDuplex } from "../voice/local-duplex.ts";
import { standalone } from "../voice/system.ts";

it("streams the replacement microphone after switching to headphones", (t) => start(t, false));
it("prepares shared playback in the tap and attaches only after the microphone opens", (t) => start(t, true));

it("keeps the exact input through post-grant headphone adjustment and ignores device changes while muted", (t) =>
	start(t, true, "exact"));
it("keeps one exact capture if the headphone echo setting already matches", (t) => start(t, true, "matching"));
it("keeps one exact capture on a speaker", (t) => start(t, true, "speaker"));
it("stops a mismatched input without a fallback capture", (t) => start(t, true, "mismatch"));
it("does not retry a refused input", (t) => start(t, true, "denied"));
it("drops a late capture after stop", (t) => start(t, true, "stop"));
it("preserves the old exact input if the echo replacement mismatches", (t) => start(t, true, "rollback"));
async function start(t: TestContext, shared: boolean, scenario?: string) {
	const secret = "private-device";
	const logs: string[] = [];
	t.mock.method(console, "debug", (m: string) => logs.push(m));
	t.mock.method(console, "error", (m: string) => logs.push(m));
	t.after(() => assert.doesNotMatch(logs.join(" "), /private-device|Headphones|private-group/));
	const ids: unknown[] = [];
	const echo: unknown[] = [];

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
		enumerateDevices: async () => [
			{ kind: "audiooutput", deviceId: "default", label: scenario === "speaker" ? "Speaker" : "Headphones" },
		],
		getUserMedia: async ({ audio }: { audio: MediaTrackConstraints }) => {
			ids.push(audio.deviceId);
			echo.push(audio.echoCancellation);

			events.push("mic");
			if (scenario === "denied") throw new Error(secret);
			const deviceId = scenario === "mismatch" || (scenario === "rollback" && ids.length > 1) ? "other" : secret;
			const track = Object.assign(new EventTarget(), {
				readyState: "live",
				enabled: true,
				muted: false,
				applyConstraints: async () => {},
				getSettings: () => ({
					deviceId,
					groupId: "private-group",
					echoCancellation: scenario === "matching" ? false : undefined,
				}),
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
		class extends EventTarget {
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
	let welcome = () => {};
	let disconnect = () => {};
	install(
		globalThis,
		"WebSocket",
		class {
			static OPEN = 1;
			onmessage?: (event: { data: string }) => void;
			onclose?: (event: { code: number; reason: string }) => void;
			constructor() {
				const me = { id: "test", connections: 1, role: "owner", connectionId: "connection" };
				welcome = () =>
					this.onmessage?.({ data: JSON.stringify({ type: "welcome", room: "room", you: me, members: [me] }) });
				disconnect = () => this.onclose?.({ code: 1006, reason: "" });
			}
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
	const phases: string[] = [];
	const captured: (string | undefined)[] = [];
	if (scenario) {
		engine.selectedInput = secret;
		engine.deviceObserver = {
			refresh: () => events.push("refresh"),
			captured: (id) => captured.push(id),
			changed: () => phases.push(engine.devicePhase),
		};
	}
	if (shared)
		engine.setOutputParticipant({
			preview: () => assert.fail(),
			openDuplex(signal) {
				signal.addEventListener("abort", () => events.push("cancel"));
				return createDuplex(signal, {
					...standalone,
					begin() {
						events.push("prepare");
					},
					attach() {
						events.push("attach");
					},
				});
			},
		});
	try {
		const started = engine.start({ duplex: true, trusted: true });
		if (scenario) {
			assert.deepEqual(events, ["prepare", "refresh", "mic"]);
			await engine.start();
			if (scenario === "stop") engine.stop();
		} else assert.deepEqual(events, shared ? ["prepare", "mic"] : ["mic"]);
		await started;
		await setImmediate();
		assert.deepEqual(
			ids,
			ids.map(() => (scenario ? { exact: secret } : undefined)),
		);
		if (scenario) {
			if (["mismatch", "denied", "stop"].includes(scenario)) {
				assert.equal(ids.length, 1);
				assert.equal(engine.running, false);
				assert.deepEqual(phases, ["starting", "stopping", "stopped"]);
				assert.ok(tracks.every((track) => track.readyState === "ended"));
				assert.deepEqual(captured, [undefined]);
				return;
			}
			const single = scenario === "matching" || scenario === "speaker";
			assert.deepEqual(echo, single ? [{ ideal: true }] : [{ ideal: true }, { ideal: false }]);
			assert.deepEqual(
				tracks.map((track) => track.readyState),
				single ? ["live"] : scenario === "rollback" ? ["live", "ended"] : ["ended", "live"],
			);
			assert.deepEqual(captured, single || scenario === "rollback" ? [secret] : [secret, secret]);
			welcome();
			engine.setMuted(true);
			devices.enumerateDevices = async () => [];
			devices.dispatchEvent(new Event("devicechange"));
			await setImmediate();
			assert.ok(engine.muted);
			assert.equal(ids.length, single ? 1 : 2);
			disconnect();
			engine.stop();
			assert.deepEqual(phases, ["starting", "active", "reconnecting", "stopping", "stopped"]);
			assert.equal(captured.at(-1), undefined);
			return;
		}

		assert.deepEqual(echo, [{ ideal: true }, { ideal: false }]);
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
