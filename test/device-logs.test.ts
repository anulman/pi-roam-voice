import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { VoiceEngine } from "../voice/engine.ts";

it("follows a switch to headphones without logging device labels or microphone settings", async (t) => {
	function install(target: object, key: string, value: unknown) {
		const original = Object.getOwnPropertyDescriptor(target, key);
		Object.defineProperty(target, key, { configurable: true, value });
		t.after(() => {
			if (original) Object.defineProperty(target, key, original);
			else Reflect.deleteProperty(target, key);
		});
	}
	const page = new EventTarget();
	install(globalThis, "document", page);
	install(globalThis, "addEventListener", page.addEventListener.bind(page));
	install(globalThis, "removeEventListener", page.removeEventListener.bind(page));
	const node = () => ({ connect() {}, disconnect() {}, start() {}, gain: { value: 1 } });
	install(
		globalThis,
		"AudioContext",
		class {
			state = "running";
			sampleRate = 48000;
			createMediaStreamSource = node;
			createGain = node;
			createScriptProcessor = node;
			createBufferSource = node;
			createBuffer() {}
			async resume() {}
			async close() {}
		},
	);
	const output = { kind: "audiooutput", deviceId: "default", label: "Private Speakers" };
	const echo: boolean[] = [];
	const devices = Object.assign(new EventTarget(), {
		enumerateDevices: async () => [output, { kind: "audioinput", label: "Private Microphone" }],
		getUserMedia: async () => {
			const track = {
				applyConstraints: async ({ echoCancellation }: { echoCancellation: { ideal: boolean } }) => {
					echo.push(echoCancellation.ideal);
				},
				getSettings: () => ({ deviceId: "private-device", groupId: "private-group" }),
				stop() {},
			};
			return { getAudioTracks: () => [track], getTracks: () => [track] };
		},
	});
	install(navigator, "mediaDevices", devices);
	const logs: string[] = [];
	const engine = new VoiceEngine(
		{ address: () => new Promise<string>(() => {}) },
		() => undefined,
		() => ({ voice: "", speed: 1 }),
		() => {},
		() => false,
		async ({ events }) => {
			logs.push(...events.map((event) => event.message));
		},
	);
	await engine.start();
	await setImmediate();
	output.label = "Private Headphones";
	devices.dispatchEvent(new Event("devicechange"));
	await setImmediate();
	engine.stop();
	assert.deepEqual(echo, [true, false]);
	assert.ok(logs.length > 0);
	assert.doesNotMatch(logs.join("\n"), /private/i);
});
