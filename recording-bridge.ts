import { randomUUID } from "node:crypto";
import { type Ctx, PI_WORKSPACE, type PiRoamPrincipal, type Watchable } from "@earendil-works/pi-roam/v1";
import type { HttpRequest, HttpResponse } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { RECORDING_PATH, SpeechKind, VoiceService } from "./contract.ts";
import { openRoom } from "./door.ts";
import { boundTo } from "./routes.ts";
import { managedBy, usableSpeech } from "./speech.ts";

export async function recordingUrl(request: HttpRequest, ctx: Ctx): Promise<HttpResponse> {
	const person = ctx.principal as PiRoamPrincipal | undefined;
	if (person?.kind !== "person" || !person.signIn || !(await managedBy(ctx).catch(() => undefined)))
		return { kind: "error", status: 403 };
	const speech = await usableSpeech(ctx);
	if (!speech || boundTo(speech, ctx) !== request.headers.get("x-voice-destination"))
		return { kind: "error", status: 409 };
	const { url } = await (await ctx.get(SignIns, {})).urlToken({ signIn: person.signIn, path: RECORDING_PATH }, ctx);
	return {
		kind: "json",
		status: 200,
		value: { url: `${url}${url.includes("?") ? "&" : "?"}target=${boundTo(speech, ctx)}` },
	};
}

/** Only PCM in, only words out. Never enroll in a session or accept playback commands. */
export async function recordingBridge(socket: import("ws").WebSocket, request: HttpRequest, ctx: Ctx) {
	let peer: WebSocket | undefined,
		closed = false,
		ready = false;
	const stops: (() => void)[] = [];
	const timer = setTimeout(close, 45000);
	function close() {
		if (closed) return;
		closed = true;
		clearTimeout(timer);
		for (const stop of stops) stop();
		peer?.close();
		socket.close(1008);
	}
	socket.on("close", close);
	socket.on("error", close);
	async function guard<T>(source: Watchable<T>, valid: (value: T) => boolean) {
		const watch = await source.watch(ctx);
		if (closed || !valid(watch.value)) {
			void watch.stop();
			throw Error("Access ended");
		}
		stops.push(() => void watch.stop().catch(() => {}));
		watch.start(async (call) => {
			if (call.kind !== "value" || call.retired || !valid(call.value)) close();
		});
		void watch.closed.then(close, close);
	}
	try {
		const id = await managedBy(ctx);
		const speech = await usableSpeech(ctx);
		if (!speech || request.query.get("target") !== boundTo(speech, ctx)) return close();
		const service = await ctx.get(VoiceService, {});
		const settings = await ctx.get(SpeechKind.contract, { workspace: PI_WORKSPACE, thing: id });
		await guard(service.manage, Boolean);
		await guard(settings.own!, (value) => value === "ownToken" in speech);
		if (!("ownToken" in speech)) await guard(settings.url!, (value) => value === speech.url);
		if (closed || socket.readyState !== socket.OPEN) return close();
		const room = `p2-clone-${randomUUID()}`;
		const upstream = await openRoom(speech, room, { id: "recorder", name: "Recorder" }, ctx, true);
		peer = upstream;
		upstream.addEventListener("error", close);
		upstream.addEventListener("close", close);
		if (closed) return upstream.close();
		// Speech sends finals in order, but a new utterance can preview before the previous decode completes.
		let pending = 0;
		upstream.addEventListener("message", (event) => {
			if (closed) return;
			try {
				if (typeof event.data !== "string") return close();
				const data = JSON.parse(event.data);
				if (!ready) {
					if (
						data.type !== "welcome" ||
						data.room !== room ||
						data.you?.id !== "recorder" ||
						data.you.role !== "owner" ||
						data.you.connections !== 1 ||
						data.members?.length !== 1 ||
						data.members[0].id !== "recorder" ||
						data.members[0].role !== "owner" ||
						data.members[0].connections !== 1 ||
						data.current !== null ||
						data.micSampleRate !== 16000
					)
						return close();
					ready = true;
					socket.send(JSON.stringify({ type: "ready" }));
					return;
				}
				if (data.type === "interim" || data.type === "final") {
					if (typeof data.text !== "string" || data.text.length > 10000) return close();
					const ahead = data.type === "interim" && pending > 0 ? pending : undefined;
					if (data.type === "final" && pending > 0) pending--;
					socket.send(JSON.stringify({ type: data.type, text: data.text, ahead }));
				} else if (data.type === "speech_end") {
					pending++;
				} else if (data.type === "talking" && data.participant === "recorder" && typeof data.on === "boolean")
					return;
				else if (!["speech_start", "vad", "config"].includes(data.type)) close();
			} catch {
				close();
			}
		});
		socket.on("message", (data, binary) => {
			if (closed) return;
			if (
				!binary ||
				!ready ||
				upstream.readyState !== WebSocket.OPEN ||
				upstream.bufferedAmount > 32000 ||
				!Buffer.isBuffer(data) ||
				data.length > 16000 ||
				data.length % 2
			)
				return close();
			upstream.send(new Uint8Array(data));
		});
	} catch {
		close();
	}
}
