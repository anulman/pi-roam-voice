import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { playSample, stopSample } from "../page-fetch.ts";
import type { DuplexClient } from "../voice/duplex-contract.ts";
import { VoiceEngine } from "../voice/engine.ts";

function install(t: TestContext, target: object, key: string, value: unknown) {
	const original = Object.getOwnPropertyDescriptor(target, key);
	Object.defineProperty(target, key, { configurable: true, value });
	t.after(() => {
		if (original) Object.defineProperty(target, key, original);
		else Reflect.deleteProperty(target, key);
	});
}

function setup(t: TestContext, initialOutput = "Speaker") {
	const engine = new VoiceEngine(
		{ address: async () => "/room" },
		() => undefined,
		() => ({ voice: "", speed: 1 }),
		() => {},
		() => false,
	);
	t.after(() => engine.stop());
	const session = Object.assign(new EventTarget(), { type: "auto" });
	install(t, navigator, "audioSession", session);
	let toggle: ((event: { isActivating: boolean }) => void) | null = null;
	install(t, navigator, "mediaSession", {
		setMicrophoneActive() {},
		setActionHandler(action: string, handler: typeof toggle) {
			if (action === "togglemicrophone") toggle = handler;
		},
	});
	const tracks: Array<EventTarget & { readyState: string; muted: boolean }> = [];
	const devices = Object.assign(new EventTarget(), {
		enumerateDevices: async () => [{ kind: "audiooutput", deviceId: "default", label: initialOutput }],
		getUserMedia: async () => {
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
	install(t, navigator, "mediaDevices", devices);
	const page = new EventTarget();
	install(t, globalThis, "document", page);
	install(t, globalThis, "addEventListener", page.addEventListener.bind(page));
	install(t, globalThis, "removeEventListener", page.removeEventListener.bind(page));
	install(t, globalThis, "location", { origin: "https://example.invalid" });
	const node = () => ({ connect() {}, disconnect() {}, gain: { value: 1 } });
	type Processor = { onaudioprocess: ((event: unknown) => void) | null };
	let input: Processor;
	let reads = 0;
	const samples = {
		inputBuffer: {
			sampleRate: 48000,
			getChannelData() {
				reads++;
				return new Float32Array(1024);
			},
		},
	};
	install(
		t,
		globalThis,
		"AudioContext",
		class {
			state = "running";
			sampleRate = 48000;
			createMediaStreamSource() {
				return {
					...node(),
					connect(processor: Processor) {
						input = processor;
					},
				};
			}
			createBuffer = () => ({});
			createBufferSource = () => ({ ...node(), start() {} });
			createGain = node;
			createScriptProcessor = node;
			async resume() {}
			async close() {}
		},
	);
	let frames = 0;
	install(
		t,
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
	return {
		engine,
		tracks,
		devices,
		session,
		toggle(active: boolean) {
			assert.ok(toggle);
			toggle({ isActivating: active });
		},
		callback() {
			const process = input.onaudioprocess;
			assert.ok(process);
			return () => process(samples);
		},
		counts: () => ({ reads, frames }),
	};
}

for (const when of ["at startup", "while listening"]) {
	it(`streams the replacement microphone after switching to headphones ${when}`, async (t) => {
		const { engine, tracks, devices, callback, counts } = setup(t, when === "at startup" ? "Headphones" : "Speaker");
		await engine.start();
		await setImmediate();
		if (when === "while listening") {
			assert.equal(tracks.length, 1);
			devices.enumerateDevices = async () => [{ kind: "audiooutput", deviceId: "default", label: "Headphones" }];
			devices.dispatchEvent(new Event("devicechange"));
			await setImmediate();
		}
		assert.deepEqual(
			tracks.map((t) => t.readyState),
			["ended", "live"],
		);
		const process = callback();
		process();
		assert.deepEqual(counts(), { reads: 1, frames: 1 });
		tracks[1]!.muted = true;
		process();
		assert.deepEqual(counts(), { reads: 1, frames: 1 });
	});
}

it("releases duplex on permission denial and allows a fresh start", async (t) => {
	const { engine, session, devices } = setup(t);
	const capture = devices.getUserMedia;
	devices.getUserMedia = async () => {
		throw new DOMException("Denied", "NotAllowedError");
	};
	const start = engine.start({ duplex: true });
	assert.equal(session.type, "play-and-record");
	await start;
	assert.equal(engine.phase, "error");
	assert.equal(engine.running, false);
	assert.equal(session.type, "auto");
	devices.getUserMedia = capture;
	await engine.start();
	assert.ok(engine.running);
});

it("ignores a duplicate start and stops a late microphone without touching its replacement", async (t) => {
	const { engine, tracks, devices, callback, counts } = setup(t);
	const capture = devices.getUserMedia;
	const permission = Promise.withResolvers<void>();
	devices.getUserMedia = async () => {
		await permission.promise;
		return capture();
	};
	const first = engine.start();
	const duplicate = engine.start();
	engine.stop();
	devices.getUserMedia = capture;
	await engine.start();
	permission.resolve();
	await Promise.all([first, duplicate]);
	await setImmediate();
	assert.deepEqual(
		tracks.map((t) => t.readyState),
		["live", "ended"],
	);
	const process = callback();
	process();
	assert.deepEqual(counts(), { reads: 1, frames: 1 });
});

for (const exposesState of [false, true]) {
	it(`waits for fresh input on headset return ${exposesState ? "with" : "without"} audio session state`, async (t) => {
		const { engine, session, tracks, toggle, callback, counts } = setup(t);
		if (exposesState) Object.assign(session, { state: "active" });
		await engine.start({ duplex: true });
		await setImmediate();
		const track = tracks[0]!;
		const old = callback();
		toggle(false);
		track.muted = true;
		track.dispatchEvent(new Event("mute"));
		assert.ok(engine.muted);
		assert.equal(session.type, exposesState ? "auto" : "play-and-record");
		toggle(true);
		track.muted = false;
		track.dispatchEvent(new Event("unmute"));
		old();
		assert.ok(engine.muted);
		assert.deepEqual(counts(), { reads: 0, frames: 0 });
		const fresh = callback();
		fresh();
		assert.ok(!engine.muted);
		assert.deepEqual(counts(), { reads: 1, frames: 1 });
		engine.stop();
		fresh();
		assert.deepEqual(counts(), { reads: 1, frames: 1 });
		assert.equal(session.type, "auto");
		assert.deepEqual(
			tracks.map((t) => t.readyState),
			["ended"],
		);
	});
}

it("unlocks each sample in the tap but plays only the latest response", async (t) => {
	const first = Promise.withResolvers<Response>();
	const started: string[] = [];
	let resumes = 0;
	let closed = 0;
	t.after(stopSample);
	install(t, globalThis, "localStorage", { getItem: () => null });
	const fetchSample = t.mock.fn(async () => new Response("second"));
	fetchSample.mock.mockImplementationOnce(() => first.promise);
	install(t, globalThis, "fetch", fetchSample);
	install(
		t,
		globalThis,
		"AudioContext",
		class {
			async resume() {
				resumes++;
			}
			async close() {
				closed++;
			}
			async decodeAudioData(bytes: ArrayBuffer) {
				return new TextDecoder().decode(bytes);
			}
			createBufferSource() {
				return {
					buffer: "",
					connect() {},
					start() {
						started.push(this.buffer);
					},
					stop() {},
				};
			}
		},
	);
	playSample({ voice: "one", speed: 1 });
	assert.equal(resumes, 1);
	playSample({ voice: "two", speed: 1 });
	assert.equal(resumes, 2);
	assert.equal(closed, 1);
	first.resolve(new Response("late"));
	await setImmediate();
	assert.deepEqual(started, ["second"]);
	stopSample();
	assert.equal(closed, 2);
});

it("ignores a stopped audio session when another one starts", async (t) => {
	const sessions: { signal: AbortSignal; client: DuplexClient }[] = [];
	const room = Promise.withResolvers<string>();
	const engine = new VoiceEngine(
		{ address: () => room.promise },
		() => undefined,
		() => ({ voice: "", speed: 1 }),
		() => {},
		() => false,
		undefined,
		{
			openDuplex: (signal) => ({
				muted: false,
				inputRequested: true,
				speaking: false,
				echoCancellation: true,
				policyGuard: () => () => {},
				dispatch() {},
				async start(client) {
					sessions.push({ signal, client });
				},
			}),
			async preview() {
				assert.fail("unexpected preview");
			},
		},
	);
	t.after(() => engine.stop());
	const page = new EventTarget();
	install(t, globalThis, "document", page);
	install(t, globalThis, "addEventListener", page.addEventListener.bind(page));
	install(t, globalThis, "removeEventListener", page.removeEventListener.bind(page));
	await engine.start();
	engine.stop();
	await engine.start();
	const [old, current] = sessions;
	assert.ok(old?.signal.aborted);
	assert.ok(current && !current.signal.aborted);
	old.client.emit({ type: "blocked" });
	assert.equal(engine.audioBlocked, false);
	current.client.emit({ type: "blocked" });
	assert.equal(engine.audioBlocked, true);
	old.client.emit({ type: "ready" });
	assert.equal(engine.audioBlocked, true);
	current.client.emit({ type: "ready" });
	assert.equal(engine.audioBlocked, false);
});
