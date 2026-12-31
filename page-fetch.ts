// The page's own requests to voice mode's routes, as the signed-in person (the sign-in's token from the page's
// storage, as the base's requests carry it): a voice's sample, played one at a time, and the voice log.

import { reportError, SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import type { ResolvedVoice } from "./choice.ts";
import { LOG_PATH, RECORDING_PATH, SAMPLE_PATH, TRANSCRIPT_PATH, VOICE_PATH } from "./contract.ts";
import { base64Of } from "./recording.ts";
import { localMedia, type VoiceMedia } from "./voice/media.ts";
import { sharedPreview } from "./voice/output.ts";
import type { LogBatch } from "./voice/protocol.ts";
import { useOutput } from "./voice/use-output.ts";

/** The headers that sign a request in as the page's person. */
function signedIn(): Record<string, string> {
	const token = localStorage.getItem(SIGN_IN_STORAGE) ?? "";
	return token === "" ? {} : { Authorization: `Bearer ${token}` };
}

/** The sample playing now, stopped by the next. */
let playing: { voice: string; controller: AbortController } | undefined;
const followers = new Set<() => void>();
const told = () => {
	for (const follow of followers) follow();
};

/** The voice whose sample plays, or is on its way. */
export const useSample = () =>
	useSyncExternalStore(
		(follow) => {
			followers.add(follow);
			return () => followers.delete(follow);
		},
		() => playing?.voice,
	);

/** Plays `voice`'s sample (the one before stopped); call in a tap, so the browser lets it play. */
export function playSample(voice: ResolvedVoice, media: Pick<VoiceMedia, "preview"> = localMedia): void {
	stopSample();
	const mine = new AbortController();
	playing = { voice: voice.voice, controller: mine };
	told();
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
			if (playing?.controller === mine) stopSample();
		});
}

/** Stops the sample playing, if any. */
export function stopSample(): void {
	playing?.controller.abort();
	playing = undefined;
	told();
}

export function usePreview() {
	const output = useOutput();
	useLayoutEffect(() => {
		if (output === null) stopSample();
		return stopSample;
	}, [output]);
	return (voice: ResolvedVoice) => {
		if (output !== null) playSample(voice, output && sharedPreview(output));
	};
}
export async function destination(signal: AbortSignal): Promise<string> {
	const response = await fetch(VOICE_PATH, { headers: signedIn(), cache: "no-store", redirect: "error", signal });
	if (!response.ok) throw Error(`HTTP ${response.status}`);
	const { destination } = (await response.json()) as { destination: string };
	if (typeof destination !== "string" || !destination) throw Error("No speech service");
	return destination;
}

export async function transcribe(audio: Uint8Array<ArrayBuffer>, expected: string, signal: AbortSignal) {
	if ((await destination(signal)) !== expected) throw Error("HTTP 409");
	signal.throwIfAborted();
	const reply = await fetch(TRANSCRIPT_PATH, {
		method: "POST",
		signal,
		redirect: "error",
		headers: { ...signedIn(), "Content-Type": "audio/wav", "X-Voice-Destination": expected },
		body: audio,
	});
	if (!reply.ok) throw Error(`HTTP ${reply.status}`);
	const answer = (await reply.json()) as { text: string };
	return answer.text;
}
export async function makeVoice(
	voice: { name: string; text: string; audio: Uint8Array },
	expected: string,
	signal: AbortSignal,
): Promise<string> {
	if ((await destination(signal)) !== expected) throw Error("HTTP 409");
	signal.throwIfAborted();
	const reply = await fetch(VOICE_PATH, {
		method: "POST",
		redirect: "error",
		signal,
		headers: { ...signedIn(), "Content-Type": "application/json", "X-Voice-Destination": expected },
		body: JSON.stringify({ ...voice, audio: base64Of(voice.audio) }),
	});
	const said = (await reply.json().catch(() => null)) as { voice?: unknown; error?: unknown } | null;
	if (!reply.ok || typeof said?.voice !== "string" || !said.voice)
		throw Error(String(said?.error ?? `HTTP ${reply.status}`));
	return said.voice;
}

/** How long the server may take to answer a batch of the log. */
const LOG_MS = 15_000;

/** Sends a batch of the voice log to the server's log (`keepalive`: a batch sent as the page goes still arrives). */
export async function sendLog(batch: LogBatch): Promise<void> {
	const reply = await fetch(LOG_PATH, {
		method: "POST",
		headers: { ...signedIn(), "Content-Type": "application/json" },
		body: JSON.stringify(batch),
		keepalive: true,
		// One that never comes back would keep all later ones waiting.
		signal: AbortSignal.timeout(LOG_MS),
	});
	// A refusal is final; a server error is tried again.
	if (reply.status >= 500) throw new Error(`HTTP ${reply.status}`);
}

export function usePreviewBytes(wav: Uint8Array<ArrayBuffer>) {
	const output = useOutput();
	const [current, set] = useState<AbortController>();
	// biome-ignore lint/correctness/useExhaustiveDependencies: changing the verified route cancels its preview.
	useLayoutEffect(() => () => current?.abort(), [current, output]);
	const play = () => {
		if (output === null) return;
		const owner = new AbortController();
		set(owner);
		const media = output ? sharedPreview(output) : localMedia;
		void media
			.preview(owner.signal, async () => wav.slice().buffer)
			.catch((error) => {
				if (!owner.signal.aborted) reportError("badlogic.voice: recording preview", error);
			})
			.finally(() => set((now) => (now === owner ? undefined : now)));
	};
	return { playing: !!current, play, stop: () => current?.abort() };
}

export async function recordingUrl(target: string, signal: AbortSignal) {
	const response = await fetch(RECORDING_PATH, {
		headers: { ...signedIn(), "X-Voice-Destination": target },
		signal,
		cache: "no-store",
		redirect: "error",
	});
	if (!response.ok) throw Error(`HTTP ${response.status}`);
	const { url } = (await response.json()) as { url: string };
	if (!url.startsWith(`${RECORDING_PATH}?`)) throw Error("Invalid speech address");
	return `${location.origin.replace(/^http/, "ws")}${url}`;
}
