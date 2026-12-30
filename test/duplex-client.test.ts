import assert from "node:assert/strict";
import { it } from "node:test";
import type { DuplexClient, DuplexCommand, DuplexDriver } from "../voice/duplex-contract.ts";
import { VoiceEngine } from "../voice/engine.ts";
import { preview } from "../voice/local-duplex.ts";
import type { OutputParticipant } from "../voice/output.ts";
import { standalone } from "../voice/system.ts";

it("keeps pending setup, capture, mute and revocation on the verified participant", async (t) => {
	const page = Object.assign(new EventTarget(), { visibilityState: "visible", hidden: false });
	for (const [name, value] of Object.entries({
		document: page,
		window: page,
		addEventListener: page.addEventListener.bind(page),
		removeEventListener: page.removeEventListener.bind(page),
	})) {
		const original = Object.getOwnPropertyDescriptor(globalThis, name);
		Object.defineProperty(globalThis, name, { value, configurable: true });
		t.after(() => {
			if (original) Object.defineProperty(globalThis, name, original);
			else Reflect.deleteProperty(globalThis, name);
		});
	}
	const start = Promise.withResolvers<void>();
	const revoked = new AbortController();
	let owner: AbortSignal | undefined;
	const events: string[] = [];
	const driver: DuplexDriver = {
		signal: revoked.signal,
		echoCancellation: true,
		muted: false,
		inputRequested: true,
		speaking: false,
		prepare(trusted) {
			assert.ok(trusted);
			events.push("prepare");
		},
		async probe(id) {
			assert.equal(id, "chosen");
			events.push("probe");
		},
		start(_client: DuplexClient, id) {
			assert.equal(id, "chosen");
			events.push("start");
			return start.promise;
		},
		dispatch(command: DuplexCommand) {
			events.push(command.type);
		},
		policyGuard() {
			return () => {};
		},
	};
	const participant: OutputParticipant = {
		openDuplex(signal) {
			assert.ok(!owner);
			owner = signal;
			return driver;
		},
		preview: () => assert.fail(),
	};
	const engine = new VoiceEngine(
		{ address: () => assert.fail() },
		() => undefined,
		() => ({ voice: "", speed: 1 }),
		() => {},
		() => false,
	);
	engine.selectedInput = "chosen";
	engine.setOutputParticipant(participant);
	engine.prepareOutput(true);
	await engine.probeInput();
	const opening = engine.start();
	await engine.start();
	engine.setMuted(true);
	assert.deepEqual(events, ["prepare", "probe", "start", "mute"]);
	revoked.abort();
	assert.ok(owner?.aborted);
	assert.equal(engine.running, false);
	engine.setOutputParticipant(null);
	await engine.start({ trusted: true, duplex: true });
	start.resolve();
	await opening;
	assert.equal(engine.running, false);
	assert.equal(engine.devicePhase, "stopped");
	assert.deepEqual(events, ["prepare", "probe", "start", "mute"]);
});

it("routes a preview through the authorized destination and disconnects on revoke", async () => {
	const life = new AbortController();
	const played = Promise.withResolvers<void>();
	const destination = {};
	let connected = false,
		closed = false;
	const context = {
		async decodeAudioData() {
			return {};
		},
		createBufferSource() {
			return {
				connect(node: unknown) {
					assert.equal(node, destination);
					connected = true;
				},
				disconnect() {
					connected = false;
				},
				start() {
					played.resolve();
				},
			};
		},
	} as unknown as AudioContext;
	const done = preview(
		life.signal,
		{
			...standalone,
			capture: () => assert.fail(),
			context: () => context,
			destination: () => destination as AudioNode,
			resume: async () => {},
			close: () => {
				closed = true;
			},
		},
		Promise.resolve(new ArrayBuffer(1)),
	);
	await played.promise;
	assert.ok(connected);
	life.abort();
	await done;
	assert.ok(!connected && closed);
});
