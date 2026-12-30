// The page's own requests to voice mode's routes, as the signed-in person (the sign-in's token from the page's
// storage, as the base's requests carry it): a voice's sample, played one at a time, and the voice log.

import { reportError, SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import type { ResolvedVoice } from "./choice.ts";
import { LOG_PATH, SAMPLE_PATH } from "./contract.ts";
import { localMedia, type VoiceMedia } from "./voice/media.ts";
import type { LogBatch } from "./voice/protocol.ts";

/** The headers that sign a request in as the page's person. */
function signedIn(): Record<string, string> {
	const token = localStorage.getItem(SIGN_IN_STORAGE) ?? "";
	return token === "" ? {} : { Authorization: `Bearer ${token}` };
}

/** The sample playing now, stopped by the next. */
let playing: AbortController | undefined;

/** Plays `voice`'s sample (the one before stopped); call in a tap, so the browser lets it play. */
export function playSample(voice: ResolvedVoice, media: Pick<VoiceMedia, "preview"> = localMedia): void {
	stopSample();
	const mine = new AbortController();
	playing = mine;
	const query = new URLSearchParams({
		voice: voice.voice,
		speed: String(voice.speed),
		language: voice.language ?? "en",
	});
	void media
		.preview(mine.signal, async () => {
			const reply = await fetch(`${SAMPLE_PATH}?${query}`, { headers: signedIn(), signal: mine.signal });
			if (!reply.ok) throw new Error(`HTTP ${reply.status}`);
			return reply.arrayBuffer();
		})
		.catch((error: unknown) => {
			if (!mine.signal.aborted) reportError("badlogic.voice: a voice's sample", error);
		})
		.finally(() => {
			if (playing === mine) stopSample();
		});
}

/** Stops the sample playing, if any. */
export function stopSample(): void {
	playing?.abort();
	playing = undefined;
}

/** Sends a batch of the voice log to the server's log (`keepalive`: a batch sent as the page goes still arrives). */
export async function sendLog(batch: LogBatch): Promise<void> {
	const reply = await fetch(LOG_PATH, {
		method: "POST",
		headers: { ...signedIn(), "Content-Type": "application/json" },
		body: JSON.stringify(batch),
		keepalive: true,
	});
	// A refusal is final; a server error is tried again.
	if (reply.status >= 500) throw new Error(`HTTP ${reply.status}`);
}
