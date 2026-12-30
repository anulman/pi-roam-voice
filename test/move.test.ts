import assert from "node:assert/strict";
import { it } from "node:test";
import { canMove, moveVoice } from "../voice/move.ts";

function fixture(muted: boolean) {
	const events: string[] = [];
	const source = {
		running: true,
		devicePhase: "active" as const,
		outputReady: true,
		muted,
		stop() {
			this.running = false;
			this.muted = false;
			events.push("stop");
		},
	};
	const target = { views: 1, send: true, ready: true, engine: { devicePhase: "stopped" as const, outputReady: true } };
	return { source, target, events, begin: (mute: boolean) => events.push(mute ? "muted" : "open") };
}

it("closes the original room once before moving with its mute state", () => {
	for (const muted of [true, false]) {
		const { source, target, events, begin } = fixture(muted);
		assert(canMove(source, target));
		moveVoice(source, target, begin);
		moveVoice(source, target, begin);
		assert.deepEqual(events, ["stop", muted ? "muted" : "open"]);
	}
});

it("keeps the source live if the destination vanished, lost permission or cannot start", () => {
	const { source, target, events, begin } = fixture(true);
	for (const next of [
		{ ...target, views: 0 },
		{ ...target, send: false },
		{ ...target, ready: false },
		{ ...target, engine: undefined },
		{ ...target, engine: { ...target.engine, outputReady: false } },
	])
		moveVoice(source, next, begin);
	source.outputReady = false;
	moveVoice(source, target, begin);
	assert.deepEqual(events, []);
});
