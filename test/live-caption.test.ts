import assert from "node:assert/strict";
import { it } from "node:test";
import { LiveCaption } from "../live-caption.ts";

it("replaces revisions, keeps a later interim across a delayed final and ignores closed callbacks", () => {
	const changes: string[] = [];
	let sent = 0;
	const socket = {
		readyState: 1,
		bufferedAmount: 0,
		send(pcm: Int16Array) {
			sent += pcm.byteLength;
		},
		close() {},
	} as unknown as WebSocket;
	const live = new LiveCaption(
		socket,
		(text) => changes.push(text),
		() => assert.fail(),
	);
	const emit = (type: string, text = "", ahead = 0) =>
		socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type, text, ahead }) }));
	for (let i = 0; i < 40; i++) live.push(new Float32Array(1600), 16000);
	assert.equal(sent, 0);
	emit("ready");
	assert.equal(sent, 32000);
	emit("interim", "I");
	emit("interim", "I read");
	emit("interim", "You", 1);
	emit("final", "I read.");
	emit("interim", "You write");
	emit("final", "You write.");
	live.close();
	emit("interim", "late");
	assert.deepEqual(changes, ["I", "I read", "I read You", "I read. You", "I read. You write", "I read. You write."]);
});
