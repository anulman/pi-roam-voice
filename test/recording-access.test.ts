import assert from "node:assert/strict";
import { it } from "node:test";
import type { Ctx } from "@earendil-works/pi-roam/v1";
import { makeVoice, SpeechRefusal, transcriptOf } from "../speech.ts";

for (const operation of ["transcribe", "save", "select"])
	for (const status of [403, 409])
		it(`recording ${operation} stops on ${status} before committing the next action`, async (t) => {
			let allowed = operation === "select",
				uploads = 0,
				selections = 0;
			const guard = async () => {
				if (!allowed) throw new SpeechRefusal("access changed", status);
			};
			const speech = { speech: "global", url: "https://synthetic.invalid", ownToken: "fixture" };
			const ctx = {
				get: async () => ({
					speak: async () => {
						selections++;
					},
				}),
			} as unknown as Ctx;
			t.mock.method(globalThis, "fetch", async () => {
				uploads++;
				allowed = false;
				return Response.json({ id: "fixture" });
			});
			await assert.rejects(
				operation === "transcribe"
					? transcriptOf(speech, new Uint8Array(2), ctx, guard)
					: makeVoice(speech, { name: "fixture", text: "test", audio: "AA==" }, ctx, guard),
				{ status },
			);
			assert.equal(uploads, Number(operation === "select"));
			assert.equal(selections, 0);
		});
