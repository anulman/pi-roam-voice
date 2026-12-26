// Voice mode's own pieces without a server: the person's room name and the commands the bridge passes, the service's
// `/voices` read, a choice against the service's offer, the prompt section a person's switch turns on (its language),
// and the microphone's refusals in words.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isCommand, roomOf } from "../bridge.ts";
import { languagesOf, resolved } from "../choice.ts";
import { voicesOf } from "../speech.ts";
import { microphoneError } from "../voice/engine.ts";
import { Interruption, isEcho } from "../voice/interruption.ts";
import { setVoice, VOICE_PROMPT, voicePrompt, voiceSection } from "../worker.ts";
import { FAKE_VOICES } from "./fake-speech.ts";

describe("the bridge", () => {
	it("gives each person a room of their own per conversation, in the service's pattern", () => {
		const a = roomOf("s-1", "1", "ann");
		assert.match(a, /^p2-[A-Za-z0-9_-]{3,160}$/);
		assert.equal(a, roomOf("s-1", "1", "ann"));
		assert.notEqual(a, roomOf("s-1", "1", "leo"));
		assert.notEqual(a, roomOf("s-1", "2", "ann"));
	});

	it("passes the room's commands only, a sentence no longer than the service takes", () => {
		for (const command of [
			{ type: "reset" },
			{ type: "vad", silence: 0.8 },
			{ type: "config", engine: "supertonic", voice: "supertonic-F1", speed: 1 },
			{ type: "speak", id: "a-0", text: "Hello." },
			{ type: "cancel" },
		])
			assert.ok(isCommand(JSON.stringify(command)), command.type);
		assert.equal(isCommand(JSON.stringify({ type: "speak", id: "a-0", text: "x".repeat(2001) })), false);
		assert.equal(isCommand(JSON.stringify({ type: "join" })), false);
		assert.equal(isCommand("not json"), false);
		assert.equal(isCommand("null"), false);
	});
});

describe("the service's voices", () => {
	it("reads /voices, an engine without languages listing none", () => {
		const voices = voicesOf(FAKE_VOICES);
		assert.deepEqual(
			voices?.engines.map((engine) => [engine.id, engine.voices.length, engine.languages.length, engine.streaming]),
			[
				["supertonic", 2, 2, false],
				["pocket", 1, 0, true],
			],
		);
		assert.deepEqual(voices?.default, { engine: "supertonic", voice: "supertonic-F1", language: "en" });
		assert.equal(voicesOf({ nothing: true }), null);
		assert.equal(voicesOf(null), null);
	});

	it("resolves a choice against the offer: the service's default for none, its engine's default for a lost voice", () => {
		const voices = voicesOf(FAKE_VOICES);
		assert.deepEqual(resolved(voices, null), {
			engine: "supertonic",
			voice: "supertonic-F1",
			speed: 1.05,
			language: "en",
		});
		assert.deepEqual(resolved(voices, { engine: "supertonic", voice: "supertonic-M1", speed: 1.2, language: "de" }), {
			engine: "supertonic",
			voice: "supertonic-M1",
			speed: 1.2,
			language: "de",
		});
		// An engine the service no longer has (a voice chosen when it had Kokoro): the service's default.
		assert.deepEqual(resolved(voices, { engine: "kokoro", voice: "kokoro-af_heart", speed: 1, language: "en" }), {
			engine: "supertonic",
			voice: "supertonic-F1",
			speed: 1,
			language: "en",
		});
		// A voice the service no longer has: its engine's first; an English-only engine: no language.
		assert.deepEqual(resolved(voices, { engine: "pocket", voice: "pocket-gone", speed: 1, language: "de" }), {
			engine: "pocket",
			voice: "pocket-alba",
			speed: 1,
		});
		assert.deepEqual(
			languagesOf(voices?.engines[0]).map((language) => language.id),
			["en", "de"],
		);
	});
});

describe("the prompt section", () => {
	it("is on while anyone's voice mode is on in the conversation, in the language of the last to switch on", () => {
		assert.equal(voiceSection("7"), undefined);
		setVoice("7", "person:ann", true, "en");
		assert.equal(voiceSection("7"), VOICE_PROMPT);
		assert.equal(voiceSection("8"), undefined, "another conversation");
		setVoice("7", "person:leo", true, "de");
		assert.match(voiceSection("7") ?? "", /Speak German: reply in German/);
		setVoice("7", "person:leo", false);
		assert.equal(voiceSection("7"), VOICE_PROMPT);
		setVoice("7", "person:ann", false);
		assert.equal(voiceSection("7"), undefined);
		assert.equal(voicePrompt("en-GB"), VOICE_PROMPT);
		assert.equal(voicePrompt(undefined), VOICE_PROMPT);
	});
});

describe("the microphone's refusals", () => {
	it("says what to do", () => {
		const denied = new Error("Permission denied");
		denied.name = "NotAllowedError";
		assert.match(microphoneError(denied), /allow it for this site/);
		const busy = new Error("busy");
		busy.name = "NotReadableError";
		assert.match(microphoneError(busy), /in use/);
	});
});

describe("the agent's echo", () => {
	const said = [
		"Okay, I'll stay quiet until there's news.",
		"The voice subagent is still publishing. I'll tell you when the voice subagent's report comes.",
	];

	it("takes the agent's speech heard back for its echo, as recognition hears it", () => {
		assert.ok(isEcho("Okay, I'll stay quiet until there's news.", said));
		// Recognition splits a compound and misses a word.
		assert.ok(isEcho("voice sub agents report.", said));
		assert.ok(isEcho("The voice sub agent is still public.", said));
	});

	it("keeps the speaker's own words, and short replies even in the agent's words", () => {
		assert.equal(isEcho("No, publish it to my account instead.", said), false);
		assert.equal(isEcho("okay stop", said), false);
		assert.equal(isEcho("Stay quiet", said), false);
	});

	it("drops an echo whose transcript arrives just after the speech ended, and one that overlapped it", () => {
		let now = 0;
		let speaking = true;
		let echoing = true;
		const did: string[] = [];
		const interruption = new Interruption({
			state: () => ({ busy: true, speaking, echoing, chatMode: false, agentName: undefined, said: () => said }),
			cutSpeech: () => did.push("cut"),
			stopRun: () => did.push("stop"),
			dropStream: () => {},
			log: () => {},
			now: () => now,
		});
		// It starts while the agent speaks; its final comes after the speech stopped, within the tail.
		interruption.speechStart();
		speaking = false;
		now = 1000;
		assert.deepEqual(interruption.final("The voice sub agent is still public."), { text: undefined, stopped: false });
		// Long after: an utterance that never overlapped the speech is the person's, whatever its words.
		echoing = false;
		interruption.speechStart();
		assert.equal(
			interruption.final("Okay, I'll stay quiet until there's news.").text,
			"Okay, I'll stay quiet until there's news.",
		);
		// Only the person's message stopped the run (as any message while the agent works); the echo did nothing.
		assert.deepEqual(did, ["stop"]);
	});
});
