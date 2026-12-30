import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { bindDiagnosticSink } from "../diagnostics.ts";
import type { DuplexClient } from "../voice/audio-contract.ts";
import { VoiceEngine } from "../voice/engine.ts";
import { type Monitor, prefix } from "../voice/room-proof.ts";
import { PendingTranscripts } from "../voice/transcripts.ts";

class Room {
	static OPEN = 1;
	readyState = 1;
	sent: string[] = [];
	onmessage?: (event: { data: string | ArrayBuffer }) => void;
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
function setup(t: TestContext) {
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
	const engine = new VoiceEngine(
		{ address: async () => "/test" },
		() => undefined,
		() => ({ voice: "", speed: 1 }),
		() => {},
		() => false,
	);
	t.after(() => engine.stop());
	let muted = false;
	engine.setOutputParticipant({
		continuity: { state: "live", subscribe: () => () => {} },
		monitor(signal, monitor) {
			assert.ok(!signal.aborted);
			proof = monitor;
		},
		preview: () => assert.fail(),
		openDuplex(signal) {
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
				async probe() {},
				async start(c) {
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
	});
	async function start() {
		await engine.start();
		await Promise.resolve();
		room.event(welcome);
		return { engine, room, proof, client, events, page, start };
	}
	return start();
}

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
