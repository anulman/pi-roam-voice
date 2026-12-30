import assert from "node:assert/strict";
import { it } from "node:test";
import { orbAction } from "../voice/orb.ts";

it("a held orb can only stop, and a stale on button cannot restart Voice", () => {
	for (const audioBlocked of [false, true])
		for (const reading of [false, true]) {
			const engine = { running: true, outputReady: false, audioBlocked, reading };
			assert.equal(orbAction(engine, true), "stop");
			assert.equal(orbAction(engine, false), "none");
			engine.outputReady = true;
			assert.equal(orbAction(engine, true), audioBlocked ? "unblock" : reading ? "interrupt" : "stop");
			engine.running = false;
			assert.equal(orbAction(engine, true), "none");
			assert.equal(orbAction(engine, false), "start");
			engine.outputReady = false;
			assert.equal(orbAction(engine, false), "none");
		}
});
