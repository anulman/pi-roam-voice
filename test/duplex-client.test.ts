import assert from "node:assert/strict";
import { it } from "node:test";
import type { DuplexClient, DuplexCommand, DuplexDriver } from "../voice/audio-contract.ts";
import { VoiceEngine } from "../voice/engine.ts";
import { type OutputParticipant, sharedPreview } from "../voice/output.ts";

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
	let client: DuplexClient | undefined;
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
		start(active: DuplexClient, id) {
			client = active;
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
	let changes = 0;
	engine.deviceObserver = { changed: () => changes++, refresh: () => {}, captured: () => {} };
	engine.setMuted(true);
	assert.ok(client);
	client.emit({ type: "muted" });
	assert.equal(changes, 0);
	client.emit({ type: "changed" });
	assert.equal(changes, 1);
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

it("hands the preview to Audio in the tap and stops a late sample on the same signal", async () => {
	const owner = new AbortController();
	const sample = Promise.withResolvers<ArrayBuffer>();
	const order: string[] = [];
	const preview = sharedPreview({
		openDuplex: () => assert.fail("preview opened the microphone"),
		async preview(signal, source) {
			order.push("preview");
			assert.equal(signal, owner.signal);
			assert.equal(source, sample.promise);
			await source;
			if (!signal.aborted) order.push("play");
		},
	});
	const done = preview.preview(owner.signal, () => {
		order.push("request");
		return sample.promise;
	});
	assert.deepEqual(order, ["request", "preview"]);
	owner.abort();
	sample.resolve(new ArrayBuffer(1));
	await done;
	assert.deepEqual(order, ["request", "preview"]);
});
