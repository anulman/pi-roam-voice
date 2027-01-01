import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { bindDiagnosticSink } from "../diagnostics.ts";
import type { DuplexClient } from "../voice/audio-contract.ts";
import { VoiceEngine } from "../voice/engine.ts";
import type { OutputParticipant } from "../voice/output.ts";
import { type Monitor, prefix } from "../voice/room-proof.ts";
import { PendingTranscripts } from "../voice/transcripts.ts";

class Room {
	static OPEN = 1;
	static CLOSED = 3;
	readyState = 1;
	sent: string[] = [];
	onmessage?: (event: { data: string | ArrayBuffer }) => void;
	onerror?: () => void;
	onclose?: (event: { code: number; reason: string }) => void;
	send(text: string) {
		this.sent.push(text);
	}
	event(message: unknown) {
		this.onmessage?.({
			data: message instanceof ArrayBuffer || typeof message === "string" ? message : JSON.stringify(message),
		});
	}
	close() {
		this.readyState = 3;
		this.onclose?.({ code: 1006, reason: "" });
	}
}
const self = { id: "test", role: "owner", connections: 1 };
const welcome = { type: "welcome", room: "fixture", you: { ...self, connectionId: "one" }, members: [self] };
function setup(t: TestContext, rejoin?: (deny: () => void) => Promise<string>, producer = false) {
	let opened = 0,
		addresses = 0;
	const page = Object.assign(new EventTarget(), { visibilityState: "visible", hidden: false });
	let room!: Room, proof!: Monitor, client!: DuplexClient;
	for (const [name, value] of Object.entries({
		document: page,
		window: page,
		location: { origin: "https://example.invalid" },
		addEventListener: page.addEventListener.bind(page),
		removeEventListener: page.removeEventListener.bind(page),
		WebSocket: class extends Room {
			constructor() {
				super();
				room = this;
			}
		},
	})) {
		const original = Object.getOwnPropertyDescriptor(globalThis, name);
		Object.defineProperty(globalThis, name, { value, configurable: true });
		t.after(() => {
			if (original) Object.defineProperty(globalThis, name, original);
			else Reflect.deleteProperty(globalThis, name);
		});
	}
	const events: string[] = [];
	const ready: string[][] = [];
	const engine = new VoiceEngine(
		{ address: async (deny) => (addresses++ && rejoin ? rejoin(deny) : "/test") },
		() => undefined,
		() => ({ voice: producer ? "chosen" : "", speed: 1 }),
		() => {},
		() => producer,
	);
	t.after(() => engine.stop());
	let muted = false;
	const participant: OutputParticipant = {
		continuity: { state: "live", subscribe: () => () => {} },
		hold: rejoin ? (signal) => !signal.aborted && proof.hold() : undefined,
		monitor(signal, monitor) {
			assert.ok(!signal.aborted);
			proof = monitor;
		},
		preview: () => assert.fail(),
		openDuplex(signal) {
			opened++;
			return {
				signal,
				echoCancellation: true,
				get muted() {
					return muted;
				},
				get inputRequested() {
					return !muted;
				},
				speaking: false,
				prepare() {},
				roomReady() {
					ready.push([...events]);
				},
				async probe() {},
				async start(c, _input, quiet) {
					muted = !!quiet;
					client = c;
				},
				dispatch(command) {
					events.push(command.type);
					if (command.type === "cancel" && events.includes("agent"))
						client.emit({ type: "ignore-until", value: Date.now() + 500 });
					if (command.type === "mute") muted = command.muted;
				},
				policyGuard() {
					return () => {};
				},
			};
		},
	};
	engine.setOutputParticipant(participant);
	async function start() {
		await engine.start();
		await Promise.resolve();
		room.event(welcome);
		return {
			engine,
			participant,
			room,
			proof,
			client,
			events,
			ready,
			page,
			start,
			latest: () => room,
			opens: () => opened,
		};
	}
	return start();
}

it("blocked playback can recover, but a late wake cannot undo Stop", async (t) => {
	const { engine, client, events, opens, room } = await setup(t);
	client.emit({ type: "blocked" });
	assert.ok(engine.audioBlocked);
	engine.unblock();
	client.emit({ type: "ready" });
	assert.ok(engine.running);
	assert.equal(engine.audioBlocked, false);

	client.emit({ type: "blocked" });
	engine.unblock();
	assert.equal(events.filter((event) => event === "unblock").length, 2);
	engine.stop("button");
	client.emit({ type: "ready" });
	client.emit({ type: "blocked" });
	assert.equal(engine.running, false);
	assert.equal(engine.audioBlocked, false);
	assert.equal(room.readyState, 3);
	assert.equal(opens(), 1);
});

it("a fresh start does not inherit mute or override a new mute before welcome", async (t) => {
	const { engine, latest } = await setup(t);
	for (const mode of ["normal", "mute during startup", "move muted"]) {
		engine.setMuted(true);
		engine.stop();
		await engine.start({ duplex: true, trusted: true, muted: mode === "move muted" });
		await Promise.resolve();
		assert.equal(engine.muted, mode === "move muted");
		if (mode === "mute during startup") engine.setMuted(true);
		latest().event(welcome);
		assert.equal(engine.muted, mode !== "normal");
	}
	engine.stop();
});

it("only the enrolled, live route may keep the same session across a page remount", async (t) => {
	const { engine, participant, room, opens } = await setup(t);
	assert.equal(engine.canReattach(participant), false);
	room.event(`${prefix}ready`);
	assert.equal(engine.canReattach(participant), true);
	engine.setMuted(true);
	assert.equal(engine.canReattach({ ...participant }), false);
	assert.equal(engine.canReattach(null), false);
	assert.equal(engine.canReattach(participant), true);
	assert.equal(engine.muted, true);
	assert.equal(opens(), 1);
	engine.stop("button");
	assert.equal(engine.canReattach(participant), false);
});

it("sends the first microphone frame after stopping and immediately restarting during managed speech", async (t) => {
	t.mock.method(Date, "now", () => 10000);
	const { engine, room, events, start } = await setup(t);
	room.event({ type: "tts_start", id: "id", sampleRate: 22050 });
	room.event(new Uint8Array([1, 2, 105, 100, 0, 64, 0, 0]).buffer);
	assert.deepEqual(events, ["start", "agent"]);
	engine.stop();
	const next = await start();
	next.client.emit({ type: "input", rate: 48000, samples: new Float32Array(1024).fill(0.05) });
	const frame: unknown = next.room.sent.at(-1);
	engine.stop();
	assert.ok(frame instanceof Int16Array);
	assert.equal(frame.byteLength, 682);
	assert.deepEqual(events, ["start", "agent"]);
});

async function open(t: TestContext) {
	const { engine, room, proof, client, events, page } = await setup(t);
	assert.deepEqual(room.sent, [`${prefix}enroll`]);
	assert.equal(proof.hold(), false);
	room.event(`${prefix}ready`);
	assert.equal(proof.check(), false);
	engine.setMuted(true);
	assert.ok(proof.hold());
	return { engine, room, proof, client, events, page };
}

for (const cause of ["route", "room"])
	it(`diagnostics distinguish ${cause} loss from a muted hold rejection`, async (t) => {
		const { engine, room, client, proof } = await open(t);
		const scope = { session: "test", conversation: "room" };
		const codes: string[] = [];
		const recording = new AbortController();
		t.after(engine.diagnostics.attach(scope));
		t.after(() => recording.abort());
		assert.ok(bindDiagnosticSink((code) => codes.push(code), recording.signal, scope));
		assert.equal(proof.hold(), false);
		const trace = client.trace();
		trace("voice.track.ended");
		trace("voice.not-declared");
		if (cause === "route") engine.setOutputParticipant(null);
		else room.close();
		assert.equal(engine.running, false);
		recording.abort();
		trace("voice.processor.stale");
		assert.deepEqual(codes, [
			"voice.hold.proof",
			"voice.track.ended",
			...(cause === "room" ? ["voice.room-close", "voice.room-close.abnormal"] : []),
			`voice.stop.${cause}`,
			"voice.stop",
		]);
	});

it("quarantines room input, output and stale transcripts until fresh proof, retaining mute", async (t) => {
	const { engine, room, proof, client, events } = await open(t);
	events.length = 0;
	engine.setMuted(false);
	engine.unblock();
	room.event({ type: "tts_start", id: "old", sampleRate: 24000 });
	room.event(new Uint8Array([2, 1, 65, 0, 0, 0]).buffer);
	client.emit({ type: "input", rate: 16000, samples: new Float32Array(1600) });
	room.event({ type: "final", text: "ignore", ms: 10 });
	assert.equal(engine.heard, undefined);
	assert.equal(room.sent.length, 1);
	assert.deepEqual(events, []);
	const pending = proof.verify();
	const nonce = room.sent.at(-1)!;
	assert.match(nonce, /^pi-room-proof:[0-9a-f-]{36}$/);
	room.event(nonce);
	assert.equal(await pending, true);
	proof.release();
	assert.ok(engine.running && engine.muted);
	room.event({ type: "final", text: "late", ms: 10 });
	assert.equal(engine.heard, undefined);
	assert.ok(proof.hold());
	const next = proof.verify();
	assert.notEqual(room.sent.at(-1), nonce);
	room.event(nonce);
	assert.equal(await next, false);
	assert.equal(engine.running, false);
});
for (const reason of ["revoke", "close", "demote", "duplicate", "pagehide", "stop"])
	it(`ends held proof on ${reason}`, async (t) => {
		const { engine, room, proof, page } = await open(t);
		const pending = proof.verify();
		switch (reason) {
			case "revoke":
				room.event(`${prefix}ended`);
				break;
			case "close":
				room.close();
				break;
			case "demote":
				room.event({ type: "member_updated", member: { ...self, role: "guest" } });
				break;
			case "duplicate":
				room.event(welcome);
				break;
			case "pagehide":
				page.dispatchEvent(new Event("pagehide"));
				break;
			case "stop":
				engine.stop();
		}
		room.event(room.sent.at(-1));
		assert.equal(await pending, false);
		assert.ok(!engine.running && !proof.check());
	});

it("never replays a cleared transcript after a delayed stop returns", async () => {
	const stop = Promise.withResolvers<{ restored: string[] }>();
	const sent: string[] = [];
	const q = new PendingTranscripts({
		busy: () => true,
		target: () => ({ stop: () => stop.promise, send: async (text) => sent.push(text) }),
		log() {},
		onChange() {},
		onError: () => assert.fail(),
	});
	q.push("stale");
	q.clear();
	stop.resolve({ restored: ["earlier"] });
	await q.flush();
	assert.deepEqual(sent, []);
});

import { roomEpoch } from "../room-lease.ts";

it("keeps equivalent refreshes but remembers transient access, agent and deployment loss", () => {
	const epoch = roomEpoch();
	const authorized = { agentThing: "agent", ticks: ["send"] };
	const guard = () => epoch("route", authorized);
	const key = guard();
	assert.ok(key);
	assert.equal(epoch("route", { ...authorized, ticks: ["send", "read"] }), key);
	for (const invalidate of [
		() => epoch("", authorized),
		() => epoch("new revision", authorized),
		() => epoch("route", null),
		() => epoch("route", { ...authorized, ticks: [] }),
		() => epoch("route", { ...authorized, agentThing: "different" }),
	]) {
		const before = guard();
		invalidate();
		assert.notEqual(guard(), before);
	}
});

async function muted(t: TestContext, address = async (_deny: () => void) => "/fresh") {
	const session = await setup(t, address);
	session.room.event(`${prefix}ready`);
	session.engine.setMuted(true);
	return session;
}
for (const order of ["speech first", "Chord first", "while verifying", "closing", "error first"])
	it(`rejoins muted on the original duplex: ${order}`, async (t) => {
		const { engine, room, proof, client, events, latest, opens, ready } = await muted(t);
		if (order === "closing") room.readyState = 2;
		if (order === "error first") room.onerror?.();
		if (order !== "speech first" && order !== "error first") assert.ok(proof.hold());
		const pending = order === "while verifying" || order === "closing" ? proof.verify() : undefined;
		room.close();
		assert.ok(proof.check());
		const result = pending ?? proof.verify();
		await new Promise((resolve) => setImmediate(resolve));
		const next = latest();
		assert.notEqual(next, room);
		room.event(`${prefix}ended`);
		next.event({ ...welcome, current: { id: "obsolete", sampleRate: 24000 } });
		next.event(`${prefix}ready`);
		const nonce = next.sent.at(-1)!;
		assert.match(nonce, /^pi-room-proof:[0-9a-f-]{36}$/);
		engine.setMuted(false);
		client.emit({ type: "input", rate: 16000, samples: new Float32Array(1600) });
		next.event({ type: "final", text: "obsolete", ms: 5 });
		next.event(new Uint8Array([2, 1, 65, 0, 0, 0]).buffer);
		assert.deepEqual(next.sent, [`${prefix}enroll`, nonce]);
		assert.equal(engine.heard, undefined);
		assert.ok(!events.includes("start") && !events.includes("human"));
		next.event(nonce);
		assert.ok(await result);
		assert.equal(ready.length, 1);
		proof.release();
		assert.ok(engine.muted && engine.running);
		assert.equal(opens(), 1);
		engine.setMuted(false);
		client.emit({ type: "input", rate: 16000, samples: new Float32Array(1600) });
		const frame: unknown = next.sent.at(-1);
		assert.ok(frame instanceof Int16Array);
		engine.stop();
	});
for (const cause of ["policy", "forbidden", "foreign", "stale", "stop", "lost again", "pagehide"])
	it(`refuses muted rejoin: ${cause}`, async (t) => {
		const { room, engine, proof, latest, page } = await muted(t, async (deny) => {
			if (cause === "forbidden") deny();
			return "/fresh";
		});
		if (cause === "policy") {
			room.onerror?.();
			room.onclose?.({ code: 1008, reason: "" });
			assert.ok(!engine.running);
			return;
		}
		room.close();
		const result = proof.verify();
		if (cause === "stop") engine.stop();
		await new Promise((resolve) => setImmediate(resolve));
		const next = latest();
		if (cause === "stop" || cause === "forbidden") assert.equal(next, room);
		next.event({ ...welcome, room: cause === "foreign" ? "elsewhere" : welcome.room });
		next.event(`${prefix}ready`);
		if (cause === "stale") next.event(prefix + crypto.randomUUID());
		if (cause === "lost again") next.close();
		if (cause === "pagehide") page.dispatchEvent(new Event("pagehide"));
		next.event(next.sent.at(-1));
		assert.equal(await result, false);
		assert.ok(!engine.running);
	});

for (const stage of ["old proof", "address", "welcome", "challenge"])
	it(`supersedes a lost connection during ${stage}`, async (t) => {
		const wait = Promise.withResolvers<string>();
		let addresses = 0;
		const { engine, room, latest, proof, opens } = await muted(t, async () =>
			++addresses === 1 && stage === "address" ? wait.promise : "/next",
		);
		const first = new AbortController();
		if (stage === "old proof") assert.ok(proof.hold());
		else room.close();
		const prior = proof.verify(first.signal);
		await new Promise((resolve) => setImmediate(resolve));
		const stale = latest();
		if (stage === "challenge") {
			stale.event(welcome);
			stale.event(`${prefix}ready`);
		}
		first.abort();
		assert.ok(proof.check());
		const pending = proof.verify(new AbortController().signal);
		await new Promise((resolve) => setImmediate(resolve));
		const next = latest();
		assert.notEqual(next, stale);
		wait.resolve("/obsolete");
		assert.equal(await prior, false);
		stale.event(welcome);
		stale.event(stale.sent.at(-1));
		assert.equal(next, latest());
		next.event(welcome);
		next.event(`${prefix}ready`);
		next.event(next.sent.at(-1));
		assert.ok(await pending);
		proof.release();
		assert.equal(opens(), 1);
		assert.ok(engine.running && engine.muted);
		engine.stop();
	});

it("applies only the current room settings after a fresh authenticated release", async (t) => {
	const { room, latest, engine, proof } = await setup(t, async () => "/fresh", true);
	room.event(`${prefix}ready`);
	engine.setMuted(true);
	engine.setEnds({ silence: 1, turn: false });
	room.close();
	const result = proof.verify();
	await new Promise((resolve) => setImmediate(resolve));
	const next = latest();
	next.event(welcome);
	engine.setEnds({ silence: 2, turn: false });
	engine.voiceChanged();
	next.event(`${prefix}ready`);
	next.event(next.sent.at(-1));
	assert.ok(await result);
	assert.equal(next.sent.length, 2);
	proof.release();
	assert.deepEqual(
		next.sent.slice(2).map((s) => JSON.parse(s)),
		[
			{ type: "vad", silence: 2, turn: false },
			{ type: "config", voice: "chosen", speed: 1 },
		],
	);
	engine.stop();
});

it("dictation accepts a normal final but drops speech frames and never flushes held words after Stop", async (t) => {
	const { engine, start, events } = await setup(t, undefined, true);
	engine.stop();
	engine.speaks = false;
	const { room } = await start();
	events.length = 0;
	room.event({ type: "tts_start", id: "id", voice: "one", sampleRate: 22050 });
	room.event(new Uint8Array([1, 2, 105, 100, 0, 64, 0, 0]).buffer);
	assert.equal(events.includes("agent"), false);
	assert.equal(events.includes("start"), false);
	assert.ok(!room.sent.some((x) => x.includes("config")));
	room.event({ type: "speech_start" });
	room.event({ type: "final", text: "Please send this.", ms: 1 });
	assert.equal(engine.heard, "Please send this.");
	room.event({ type: "speech_start" });
	room.event({ type: "final", text: "And here is", ms: 1, unfinished: true, silence: 0.5 });
	assert.notEqual(engine.heard, "And here is");
	engine.stop("button");
	assert.notEqual(engine.heard, "And here is");
	assert.equal(engine.waiting, 0);
});

it("capture failure drops the offline queue before a new start", async (t) => {
	const { engine, room, client, start } = await setup(t, undefined, true);
	room.event({ type: "speech_start" });
	room.event({ type: "final", text: "An offline message.", ms: 1 });
	assert.equal(engine.waiting, 1);
	client.emit({ type: "error", error: new Error("input gone") });
	assert.equal(engine.running, false);
	assert.equal(engine.waiting, 0);
	await start();
	assert.equal(engine.waiting, 0);
	engine.stop();
});

it("signals only the current owner after applying startup mute", async (t) => {
	const { engine, room, ready, latest } = await setup(t);
	assert.deepEqual(ready, [[]]);
	room.event(welcome);
	engine.stop();
	await engine.start({ duplex: true, trusted: true, muted: true });
	await Promise.resolve();
	room.readyState = Room.OPEN;
	room.event(welcome);
	assert.equal(ready.length, 1);
	latest().event(welcome);
	assert.equal(ready.length, 2);
	assert.equal(ready.at(-1)?.at(-1), "mute");
	engine.stop();
	await engine.start();
	await Promise.resolve();
	latest().event({ ...welcome, members: [] });
	assert.equal(ready.length, 2);
	engine.stop();
});
for (const same of [true, false])
	it(`room readiness after reconnect, matching owner: ${same}`, async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { engine, room, ready, latest } = await setup(t);
		room.close();
		t.mock.timers.tick(2000);
		await new Promise((resolve) => setImmediate(resolve));
		assert.notEqual(room, latest());
		assert.equal(ready.length, 1);
		latest().event(same ? welcome : { ...welcome, room: "foreign" });
		assert.equal(ready.length, same ? 2 : 1);
		if (same) assert.equal(ready.at(-1)?.at(-1), "return");
		else assert.equal(engine.running, false);
		engine.stop();
	});

for (const action of ["return", "stop", "policy", "revoke", "demote", "mute"])
	it(`a live room keeps sending and receiving across a long page outage: ${action}`, async (t) => {
		const { room, proof, engine, client, opens, events } = await setup(t, undefined, true);
		room.event(`${prefix}ready`);
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 5000 });
		room.event({ type: "speech_start" });
		room.event({ type: "final", text: "Keep this.", ms: 1 });
		assert.equal(engine.waiting, 1);
		assert.ok(proof.pageIndependent?.());
		t.mock.timers.tick(120000);
		assert.equal(engine.waiting, 1);
		const speak = () => client.emit({ type: "input", rate: 16000, samples: new Float32Array(1600) });
		speak();
		const sent: unknown = room.sent.at(-1);
		assert.ok(sent instanceof Int16Array);
		room.event({ type: "tts_start", id: "id", sampleRate: 22050 });
		room.event(new Uint8Array([1, 2, 105, 100, 0, 64, 0, 0]).buffer);
		assert.ok(events.includes("agent"));
		if (action === "stop") engine.stop("button");
		if (action === "mute") engine.setMuted(true);
		if (action === "revoke") room.event(`${prefix}ended`);
		if (action === "demote") room.event({ type: "member_updated", member: { ...self, role: "guest" } });
		if (action === "policy") room.onclose?.({ code: 1008, reason: "" });
		assert.equal(engine.running, action === "return" || action === "mute");
		assert.equal(opens(), 1);
		if (action !== "return") {
			const before = room.sent.length;
			speak();
			assert.equal(room.sent.length, before);
		}
		engine.stop();
	});

for (const action of ["closed", "healthy", "policy", "stop"])
	it(`foreground after a missing close notification: ${action}`, async (t) => {
		const { room, engine, latest, opens, page, client } = await setup(t);
		room.event(`${prefix}ready`);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		page.visibilityState = "hidden";
		page.hidden = true;
		page.dispatchEvent(new Event("visibilitychange"));
		if (action !== "healthy") room.readyState = 3;
		page.hidden = false;
		page.visibilityState = "visible";
		page.dispatchEvent(new Event("visibilitychange"));
		if (action === "policy") room.onclose?.({ code: 1008, reason: "" });
		if (action === "stop") engine.stop();
		t.mock.timers.tick(1);
		t.mock.timers.tick(5000);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(opens(), 1);
		if (action === "closed") {
			assert.notEqual(latest(), room);
			const speak = () => client.emit({ type: "input", rate: 16000, samples: new Float32Array(1600) });
			speak();
			assert.equal(latest().sent.length, 0);
			latest().event(welcome);
			speak();
			const frame: unknown = latest().sent.at(-1);
			assert.ok(frame instanceof Int16Array);
		} else assert.equal(latest(), room);
		assert.equal(engine.running, action === "closed" || action === "healthy");
		engine.stop();
	});
