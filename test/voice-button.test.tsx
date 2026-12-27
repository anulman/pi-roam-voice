// Voice mode on the page (page stand-ins): the composer's microphone shows only in a session's conversation, while the
// speech service is set up and the reader may send to the agent; a tap without a microphone (jsdom has none) says why
// on the button and in the line under the composer. The Speech service's Settings: on this machine or on another one. The Voice section of the person's settings lists the service's
// voices, and a voice picked is saved as the person's preference.

import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import {
	allow,
	constant,
	BACKGROUND_CONTEXT as context,
	type JsonValue,
	type SessionId,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { type PageStandIns, pageStandIns, type StandIn, standInValue } from "@earendil-works/pi-roam/v1/testing/page";
import { waitFor } from "@testing-library/dom";
import { type OwnProgress, type ServiceFailure, VoiceMode, VoiceService, type Voices } from "../contract.ts";
import { voicesOf } from "../speech.ts";
import { SpeechSettings } from "../speech-settings.tsx";
import { VoiceButton, VoiceStatus } from "../voice-button.tsx";
import { VoiceSection } from "../voice-settings.tsx";
import { FAKE_VOICES } from "./fake-speech.ts";

const pi = ids.workspace("pi");
const session = ids.session("talk") as SessionId;
const conversation = "1" as ConversationKey;
const TREE = { workspace: pi, kind: ids.kind("pi.things.pi"), name: "Root" };
const VOICES = voicesOf(FAKE_VOICES) as Voices;

let page: PageStandIns | undefined;
afterEach(async () => {
	await page?.close(context);
	page = undefined;
});

/** The speech service as the server would serve it: set up or not, its voices. */
function service(configured: boolean, failed: ServiceFailure | null = null): StandIn {
	const on = standInValue(configured);
	const voices = standInValue<JsonValue>(configured && failed === null ? (VOICES as unknown as JsonValue) : null);
	const failure = standInValue<JsonValue>(failed as unknown as JsonValue);
	const version = standInValue<JsonValue>(failed === null ? "0.2.0" : null);
	return {
		serve: (host, calls) =>
			host.serve(
				VoiceService,
				(params, _principal, _admitted, self) => ({
					configured: on.watch(self),
					voices: voices.watch(self) as never,
					failure: failure.watch(self) as never,
					version: version.watch(self) as never,
					refresh: (ctx) =>
						calls.answer({ contract: VoiceService.name, params, method: "refresh", args: null }, ctx),
					roomUrl: (args, ctx) =>
						calls.answer({ contract: VoiceService.name, params, method: "roomUrl", args }, ctx),
				}),
				{ admit: () => constant(allow({})) },
			),
	};
}

/** The session's conversation and voice mode switch on its worker, for a reader with `ticks`. */
function worker(ticks: readonly ("read" | "send" | "stop")[]): StandIn {
	return {
		session,
		serve: (host, calls) => {
			const view = standInValue<JsonValue>(null);
			const returned = standInValue<JsonValue>([]);
			host.serve(
				AgentConversation,
				(params, _principal, _admitted, self) => {
					const answer = (method: string) => (args: unknown, ctx: typeof context) =>
						calls.answer({ contract: AgentConversation.name, params, method, args }, ctx);
					return {
						view: () => view.watch(self),
						returned: () => returned.watch(self) as never,
						entries: answer("entries"),
						image: answer("image"),
						submit: answer("submit"),
						withdraw: answer("withdraw"),
						take: answer("take"),
						abort: answer("abort"),
						compact: answer("compact"),
						cancelCompaction: answer("cancelCompaction"),
					} as never;
				},
				{ admit: () => constant(allow({ granted: [...ticks] })) },
			);
			const on = standInValue(false);
			host.serve(
				VoiceMode,
				(params, _principal, _admitted, self) => ({
					on: () => on.watch(self),
					set: (args, ctx) => calls.answer({ contract: VoiceMode.name, params, method: "set", args }, ctx),
				}),
				{
					admit: () =>
						constant(
							allow({ granted: ticks.includes("send") ? (["read", "send"] as const) : (["read"] as const) }),
						),
				},
			);
		},
	};
}

/** The composer's two parts, where a session's composer draws them. */
function Composer() {
	const where = { workspace: session, session, conversation };
	const props = { where, insert: () => {}, focus: () => {} };
	return (
		<div>
			<VoiceButton {...props} />
			<VoiceStatus {...props} />
		</div>
	);
}

async function open(serve: readonly StandIn[]): Promise<PageStandIns> {
	page = await pageStandIns(
		{
			tree: TREE,
			serve,
			builtIns: ["things", "preferences"],
			answers: () => null,
		},
		context,
	);
	return page;
}

it("shows the microphone for a reader who may send, while the speech service is set up; a tap says why it can't listen", async () => {
	const p = await open([service(true), worker(["read", "send", "stop"])]);
	p.render(<Composer />);
	const button = await p.screen.findByRole("button", { name: "Turn voice mode on" });
	await p.user.click(button);
	// jsdom has no microphone: the reason is on the button and under the composer.
	await waitFor(() =>
		assert.match(document.querySelector("[data-voice-line]")?.textContent ?? "", /needs the page over https/),
	);
	await p.screen.findByRole("button", { name: /Voice error: The microphone needs the page over https/ });
	assert.deepEqual(
		p.errors.filter((error) => !/\[voice\]/.test(String(error))),
		[],
	);
});

it("shows nothing for a reader who may only read the conversation", async () => {
	const p = await open([service(true), worker(["read"])]);
	p.render(<Composer />);
	// The service answered (the section reads it), and the button stays away.
	p.render(<VoiceSection />);
	await p.screen.findByText("Voice");
	assert.equal(document.querySelector("[data-voice-button]"), null);
});

it("shows nothing while the speech service isn't set up", async () => {
	const p = await open([service(false), worker(["read", "send", "stop"])]);
	p.render(<VoiceSection />);
	await p.screen.findByText(/needs its speech server/);
	p.render(<Composer />);
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(document.querySelector("[data-voice-button]"), null);
});

it("lists the service's voices in the Voice section and saves the one picked as the person's", async () => {
	const p = await open([service(true)]);
	p.render(<VoiceSection />);
	// No choice yet: the service's default.
	await waitFor(() =>
		assert.equal(document.querySelector("[data-voice-voice]")?.getAttribute("data-voice-voice"), "supertonic-F1"),
	);
	await p.user.click(await p.screen.findByText("F1"));
	await p.user.click(await p.screen.findByText("M1"));
	await waitFor(() => {
		const saved = p.log.calls.find((call) => call.method === "set" && String(call.contract).includes("preferences"));
		assert.deepEqual((saved?.args as { value?: unknown } | undefined)?.value, {
			engine: "supertonic",
			voice: "supertonic-M1",
			speed: 1.05,
			language: "en",
		});
	});
});

/** The Speech service's Settings for its admin, reading `data`, and what `setOwn` was asked. */
async function speechSettings(
	data: { own: boolean; asked?: boolean; url?: string; tokenSet?: boolean },
	progress: Partial<OwnProgress> = {},
	failure: ServiceFailure | null = null,
) {
	const calls: unknown[] = [];
	const held = {
		data: {
			url: "",
			tokenSet: false,
			asked: data.own,
			...data,
			ownProgress: { supported: true, phase: "off", done: 0, total: 0, problem: null, ...progress },
		},
		can: {
			manage: {
				setOwn: async (args: unknown) => {
					calls.push(args);
					return null;
				},
			},
		},
	};
	const p = await open([service(true, failure)]);
	const props = { held, readOnly: false } as unknown as Parameters<typeof SpeechSettings>[0];
	p.render(<SpeechSettings {...props} />);
	return { p, calls };
}

it("offers to set this machine up first: what it downloads and the voices' licence, then the button", async () => {
	const { p, calls } = await speechSettings({ own: true, asked: false });
	await p.screen.findByText("On this machine");
	await p.screen.findByText("Not set up");
	const licence = await p.screen.findByRole("link", { name: "Its licence (OpenRAIL-M)" });
	assert.match(licence.getAttribute("href") ?? "", /3cadd1ee6394adea1bd021217a0e650ede09a323\/LICENSE$/);
	assert.equal(document.querySelector("[data-speech-address]"), null);
	assert.deepEqual(calls, []);
	await p.user.click(await p.screen.findByRole("button", { name: "Download 1.1 GB and start" }));
	await waitFor(() => assert.deepEqual(calls, [{ own: true }]));
});

it("says how far this machine's speech server is, then what runs", async () => {
	const { p } = await speechSettings({ own: true }, { phase: "downloading", done: 270e6, total: 1070e6 });
	await p.screen.findByText("Downloading: 25 % of 1.1 GB");
	assert.equal(document.querySelector("[data-speech-set-up]"), null);
	await page?.close(context);
	const running = await speechSettings({ own: true }, { phase: "ready" });
	await running.p.screen.findByText("pi-speech 0.2.0, 2 voices");
});

it("says why it failed", async () => {
	const { p } = await speechSettings({ own: true }, { phase: "failed", problem: "no space left" });
	await p.screen.findByText("Failed; trying again");
	await p.screen.findByText("no space left");
});

it("asks for another machine's address and token only there, and says how to run it", async () => {
	const { p } = await speechSettings({ own: false });
	await p.screen.findByText("On another machine");
	const how = await p.screen.findByRole("link", { name: "How to run it there" });
	assert.match(how.getAttribute("href") ?? "", /speech\/README\.md#on-another-machine$/);
	assert.ok(document.querySelector("[data-speech-address]") && document.querySelector("[data-speech-new-token]"));
	assert.equal(document.querySelector("[data-speech-server]"), null, "nothing to say of no address");
	await page?.close(context);
	// Where the plugin has no server for this machine, there is nothing to choose.
	await speechSettings({ own: false }, { supported: false });
	await waitFor(() => assert.ok(document.querySelector("[data-speech-address]")));
	assert.equal(document.querySelector("[data-speech-where]"), null);
});

it("says plainly when what answers there is not this server, or too old", async () => {
	const there = { own: false, url: "https://voice.example.com", tokenSet: true };
	const { p } = await speechSettings(there, {}, { kind: "other", detail: "" });
	await p.screen.findByText("Can't be used");
	await p.screen.findByText(/^This is not pi-speech/);
	await page?.close(context);
	const old = await speechSettings(there, {}, { kind: "old", detail: "0.1.9" });
	await old.p.screen.findByText(/too old \(0\.1\.9\)/);
	await page?.close(context);
	// Everyone reads it in their own settings too.
	const section = await open([service(false, { kind: "other", detail: "" })]);
	section.render(<VoiceSection />);
	await section.screen.findByText(/^This is not pi-speech/);
});
