import assert from "node:assert/strict";
import { it } from "node:test";
import { capture } from "../capture.ts";

for (const phase of ["normal", "closed before permission", "failed resume"])
	it(`voice creation releases its track: ${phase}`, async (t) => {
		let stopped = 0;
		const node = { connect() {} };
		class Audio {
			sampleRate = 16000;
			async resume() {
				if (phase === "failed resume") throw Error("cannot resume");
			}
			async close() {}
			createMediaStreamSource() {
				return node;
			}
			createScriptProcessor() {
				return { ...node };
			}
		}
		for (const [target, key, value] of [
			[globalThis, "AudioContext", Audio],
			[
				navigator,
				"mediaDevices",
				{
					getUserMedia: async () => ({
						getAudioTracks: () => [
							Object.assign(new EventTarget(), { readyState: "live", enabled: true, muted: false }),
						],
						getTracks: () => [
							{
								stop() {
									stopped++;
								},
							},
						],
					}),
				},
			],
		] as const) {
			const old = Object.getOwnPropertyDescriptor(target, key);
			Object.defineProperty(target, key, { configurable: true, value });
			t.after(() => {
				if (old) Object.defineProperty(target, key, old);
				else Reflect.deleteProperty(target, key);
			});
		}
		const owner = new AbortController();
		const pending = capture(owner.signal, () => assert.fail());
		if (phase === "closed before permission") owner.abort();
		if (phase === "normal") {
			const recording = await pending;
			assert.equal(stopped, 0);
			const result = recording.stop();
			assert.equal(stopped, 1);
			await result;
		} else await assert.rejects(pending);
		assert.equal(stopped, 1);
	});
