import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { TRANSCRIPT_PATH, VOICE_PATH } from "../contract.ts";
import { VoiceDraft } from "../voice-draft.ts";

function fixture(t: TestContext) {
	const sent: string[] = [];
	let target = "A",
		fail = false;
	const old = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
	Object.defineProperty(globalThis, "localStorage", { value: { getItem: () => null }, configurable: true });
	t.after(() => {
		if (old) Object.defineProperty(globalThis, "localStorage", old);
		else Reflect.deleteProperty(globalThis, "localStorage");
	});
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		assert.equal(init.redirect, "error");
		if (!init.method) return Response.json({ destination: target });
		sent.push(url);
		if (url === TRANSCRIPT_PATH) return Response.json({ text: "heard" });
		assert.equal(JSON.parse(String(init.body)).text, "corrected");
		return fail ? Response.json({ error: "no" }, { status: 400 }) : Response.json({ voice: "ok" });
	});
	return {
		draft: new VoiceDraft(),
		sent,
		change: () => {
			target = "B";
		},
		fail: (f: boolean) => {
			fail = f;
		},
	};
}
const wav = new Uint8Array([1]);
it("transcribes once, saves only on request, sends edits once and rejects simultaneous and repeated saves", async (t) => {
	const { draft, sent } = fixture(t);
	assert.equal(await draft.hear(wav, draft.next()), "heard");
	assert.deepEqual(sent, [TRANSCRIPT_PATH]);
	const save = () => draft.save("name", "corrected", wav);
	assert.deepEqual(await Promise.all([save(), save()]), ["ok", undefined]);
	assert.equal(await save(), undefined);
	assert.deepEqual(sent, [TRANSCRIPT_PATH, VOICE_PATH]);
});
it("a failed save reports the error, retry requires another call", async (t) => {
	const { draft, sent, fail } = fixture(t);
	fail(true);
	await assert.rejects(draft.save("name", "corrected", wav), /no/);
	assert.deepEqual(sent, [VOICE_PATH]);
	fail(false);
	assert.equal(await draft.save("name", "corrected", wav), "ok");
});
it("neither a cancelled take nor a changed speech destination sends audio", async (t) => {
	const { draft, sent, change } = fixture(t);
	const s = draft.next();
	draft.next();
	await assert.rejects(draft.hear(wav, s));
	change();
	await assert.rejects(draft.hear(wav, draft.next()), /409/);
	await assert.rejects(draft.save("name", "corrected", wav), /409/);
	assert.deepEqual(sent, []);
});
