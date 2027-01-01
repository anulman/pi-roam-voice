// Voice mode in the browser, one voice room per conversation (p2's /voice/room, bridged to the speech service's
// /room). The microphone goes to the room: each finished utterance becomes this person's message in the conversation,
// and the others hear it. The owner's browser has the agent's new answers read aloud sentence by sentence (each with
// a stable ID, `<answer>-<index>`, so the owner's other tabs do not say it twice); the room synthesizes them once and
// everyone hears them. A tap on the orb while it speaks stops the speech (for the room when the owner taps, else for
// this browser); a message while the agent works stops that run first, and "stop" stops it without a message.
// Transcripts wait in order until the conversation accepted them (transcripts.ts), so a link that drops for a while
// loses none.
//
// The audio pipeline is pibot's (badlogic/pibot src/client at 2ef6b69), ported as a unit: its microphone constraints
// (applied again after getUserMedia), a microphone AudioContext of its own, the playback stream with its voice chain
// and reference tap (playback.ts), its input blocking (0 while speech starts, 500 ms after it ends or is cancelled), and
// its barge-in detector and state transitions (barge-in.ts). Only the backend is p2's: the conversation instead of
// pibot's server, and the room's speech instead of pibot's TTS frames.
//
// Barge-in is pibot's detector, while the agent's speech plays (policy.ts): the microphone is buffered, not streamed;
// sound the playback does not explain streams the speaker from a second before, while the agent goes on speaking.
// Only words interrupt (interruption.ts): once the room's interim (or final) transcript holds a real word, the speech
// is cut and the run stopped (outside chat mode), whether the agent spoke or only worked; a trigger the room never
// hears as words is dropped. A transcript without words is never sent.
//
// What happens is also logged to the server (`sendLog`, batched): a phone's console is out of reach.
//
// Ported from p2's voice plugin (apps/p2/plugins/voice/engine.ts) by way of the game lab's copy: the room's address is
// a single-use one asked for at each connect, the conversation is followed through the page's `overlap`. Added for
// phones: the playback context is made and unlocked right after the microphone opened (never before it: see `LocalDuplex.start`),
// and coming back to the page (a locked screen, another app) takes the screen's wake lock again and resumes the audio,
// or asks for a tap where the browser holds it back. Added against echoes: the agent's own speech heard back is
// dropped also when its transcript arrives just after the speech ended, and when recognition heard it a little
// differently (`interruption.ts`, `isEcho`).

import { type Watchable, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { Action, ConversationView } from "@earendil-works/pi-roam/v1/web";
import { type DiagnosticSink, isDiagnosticCode, VoiceDiagnostics } from "../diagnostics.ts";
import { responses } from "./answers.ts";
import { BargeInDetector, type BargeInPhase, Pcm16kResampler } from "./barge-in.ts";
import type { DevicePhase } from "./devices.ts";
import type { DuplexDriver, DuplexEvent } from "./duplex-contract.ts";
import { ECHO_TAIL_MS, Interruption } from "./interruption.ts";
import { localMedia, type VoiceMedia } from "./media.ts";
import { ManagedMedia, type OutputParticipant } from "./output.ts";
import { bargeInPhase, ECHO_END_MS, endNow } from "./policy.ts";
import {
	AGENT_AUDIO,
	HUMAN_AUDIO,
	HUMAN_RATE,
	type LogBatch,
	MAX_LOG_EVENTS,
	MAX_LOG_MESSAGE,
	parseRoomFrame,
	type RoomCommand,
	type RoomEvent,
	type RoomMember,
	type UtteranceEnd,
} from "./protocol.ts";
import { prefix, RoomProof } from "./room-proof.ts";
import { isStopCommand, SpeechChunker } from "./speech-text.ts";
import { PendingTranscripts, type TranscriptTarget, voiceMessage } from "./transcripts.ts";

/**
 * `preparing`: an answer's speech is asked for and nothing plays yet; `speaking`: the speech stream is open;
 * `talking`: someone else in the room is talking.
 */
export type VoicePhase =
	| "off"
	| "connecting"
	| "listening"
	| "hearing"
	| "thinking"
	| "working"
	| "talking"
	| "preparing"
	| "speaking"
	| "error";

/** Where the voice room is: a single-use address of the person's room of the conversation, asked for at each connect. */
export type VoiceRoom = { address: (onForbidden: () => void) => Promise<string> };

/**
 * Calls `listener` with `watchable`'s value now and at each change, until the answer is called; the watch made through
 * `run`, its refusal told to `refused` in its words (unless the answer was called first).
 */
function follow<T>(
	watchable: Watchable<T>,
	run: Action["overlap"],
	listener: (value: T) => void,
	refused: (why: string) => void,
): () => void {
	const ended = new AbortController();
	void run((ctx) => watchable.watch(withAbortSignal(ended.signal, ctx))).then((watched) => {
		if (ended.signal.aborted) return;
		if (watched.kind === "failed") return refused(watched.error);
		listener(watched.value.value);
		watched.value.start(async (call) => {
			if (call.kind === "value") listener(call.value);
		});
	});
	return () => ended.abort();
}

/**
 * What voice mode needs of the conversation: its view, and sending (with a request ID kept across retries, so the
 * server admits a message once) and stopping as the owner.
 */
export type VoiceChat = TranscriptTarget & {
	readonly view: Watchable<ConversationView | null> | undefined;
	/** Chat mode is on: people talk with each other, Pi answers when addressed (`voiceMessage`). */
	readonly chatMode: boolean;
	/** What people call the agent ("Pi" unless the owner renamed it): "Claude, …" addresses it by voice. */
	readonly agentName: string;
	/** The page's `overlap` (`useAction`'s), through which the engine follows `view`. */
	readonly run: Action["overlap"];
};

/** What an engine is given of the conversation it is in (`VoiceEngine`'s constructor says what each is). */
export type VoicePlace = {
	readonly room: VoiceRoom;
	readonly chat: () => VoiceChat | undefined;
	readonly settings: () => VoiceSettings;
	readonly onChange: () => void;
};

/** The voice (an ID of the speech server's), the speed and the language. */
export type VoiceSettings = { voice: string; speed: number; language?: string };

const targetSttSampleRate = 16000;
/** The room's largest microphone frame: 16000 bytes of PCM16. */
const MAX_MIC_SAMPLES = 8000;
/** How often the microphone's levels go to the voice log: while the agent's speech plays, and while someone speaks. */
const LEVELS_MS = 1000;
/** How often while nothing louder than the floor is heard and nothing plays. */
const QUIET_LEVELS_MS = 10_000;
/** A sentence whose speech has not ended this long after it was asked for is given up (the room queues them). */
const SPEAK_TIMEOUT_MS = 120_000;
/**
 * How many of the owner's sentences wait in the room at a time; the rest wait here. The room refuses more than 32
 * pending, and an answer committed at once can bring more: each refused sentence was a gap in the speech.
 */
const MAX_IN_ROOM = 8;
/** How long, and how many of, the sentences asked of the room count for the echo check. */
const SPOKEN_KEPT_MS = 60_000;
const SPOKEN_KEPT = 40;
/** How long the last transcript and a passing error stay visible. */
const HEARD_MS = 5000;
const ERROR_MS = 8000;
const LOG_FLUSH_MS = 2000;
/** The bridge's close code when the speech service has no address or token (`bridge.ts`), and how often it is asked again. */
const UNSET_CODE = 1013;
const UNSET_RETRY_MS = 10_000;
/** Events kept while the server cannot be reached; older ones are dropped (and counted). */
const LOG_BUFFER = 500;
/** How many answer keys `#skip` and `#silenced` keep: older answers are below the baseline or done anyway. */
const KEPT_ANSWERS = 200;

function validMember(member: RoomMember, leaving = false) {
	return (
		typeof member?.id === "string" &&
		!!member.id &&
		(member.role === "owner" || member.role === "guest") &&
		Number.isSafeInteger(member.connections) &&
		(leaving ? member.connections >= 0 : member.connections > 0)
	);
}

/** Adds `key` to `set`, dropping the oldest beyond KEPT_ANSWERS (a Set keeps insertion order). */
function remember(set: Set<string>, key: string): void {
	set.delete(key);
	set.add(key);
	for (const old of set) {
		if (set.size <= KEPT_ANSWERS) break;
		set.delete(old);
	}
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Why voice mode could not start, in words that say what to do (the microphone's refusal, a page without https). */
export function microphoneError(error: unknown, selected = false): string {
	const name = error instanceof Error || error instanceof DOMException ? error.name : "";
	if (name === "NotAllowedError" || name === "SecurityError")
		return "The microphone is not allowed: allow it for this site in the browser's settings, then tap again";
	if (name === "NotFoundError" || name === "OverconstrainedError")
		return selected
			? "Selected microphone unavailable. Reconnect it or ask for audio devices to choose another microphone."
			: "No microphone found";
	if (name === "NotReadableError") return "The microphone is in use by another app";
	if (typeof navigator !== "undefined" && navigator.mediaDevices === undefined)
		return "The microphone needs the page over https";
	return messageOf(error);
}

/** What was there when voice mode started (never read): answers up to this entry, and the one streaming then. */
type Baseline = { entry: number; live: string | undefined };

function baselineOf(view: ConversationView): Baseline {
	let entry = -1;
	for (const record of view.entries) entry = Math.max(entry, record.id);
	return { entry, live: responses(view).find((answer) => !answer.done)?.key };
}

export class VoiceEngine {
	phase: VoicePhase = "off";
	/** Loudness 0..1 of what is heard or said now, for the orb. */
	level = 0;
	error: string | undefined;
	/** The last transcript, for a few seconds after it arrived. */
	heard: string | undefined;
	/** The sentence being said now. */
	saying: string | undefined;
	/** The last error and when it happened (kept after `error` clears, for the settings sheet). */
	lastError: { message: string; at: number } | undefined;
	/** The browser holds the audio back (a suspended AudioContext): a tap on the orb calls `unblock()`. */
	audioBlocked = false;

	#chat: () => VoiceChat | undefined;
	#settings: () => VoiceSettings;
	#onChange: () => void;
	#room: VoiceRoom;
	readonly #producer: () => boolean;
	readonly #sendLog: ((batch: LogBatch) => Promise<void>) | undefined;
	readonly diagnostics = new VoiceDiagnostics();
	selectedInput = "";
	#devicePhase: DevicePhase = "stopped";
	get devicePhase() {
		return this.#devicePhase;
	}
	get capturedInput() {
		return this.#output?.active?.capturedInput;
	}
	deviceObserver?: { refresh(): void; changed(): void; captured(id?: string): void };
	#phaseChanged(phase: DevicePhase) {
		if (this.#devicePhase === phase) return;
		this.#devicePhase = phase;
		this.deviceObserver?.changed();
	}
	#output?: ManagedMedia | null;
	forget?: () => void;
	#ownerRoom?: string;
	#awaitingOwner = false;
	#proof = new RoomProof();
	#rejoin?: PromiseWithResolvers<boolean> & { dialing: boolean };
	get #held() {
		return !!this.#rejoin || this.#proof.held;
	}
	#holdRoom() {
		if (!this.#output?.participant.hold || this.#rejoin) return false;
		if (this.#held) return true;
		if (this.#output.participant.continuity?.state === "held") return false;
		const driver = this.#output.active;
		if (!driver?.muted || driver.inputRequested || !this.#proof.enrolled) return false;
		if (this.#output.participant.hold(driver.signal)) return true;
		this.stop("room");
		return false;
	}
	#retireRoom() {
		const socket = this.#socket;
		this.#socket = undefined;
		this.#proof.end();
		this.#rejoin?.resolve(false);
		this.#rejoin = { ...Promise.withResolvers<boolean>(), dialing: false };
		socket?.close();
	}
	async #verifyRoom(signal?: AbortSignal) {
		const prior = this.#proof;
		if (this.#socket && (await prior.verify(this.#socket))) return true;
		const rejoin = this.#rejoin;
		if (signal?.aborted || !rejoin || rejoin.dialing || prior !== this.#proof || this.#socket) return false;
		rejoin.dialing = true;
		const address = await this.#room.address(() => {
			if (this.#rejoin === rejoin) this.stop("authority");
		});
		if (this.#rejoin !== rejoin) return false;
		this.#open(address);
		return rejoin.promise;
	}
	#freshInput = false;
	#monitor() {
		const driver = this.#output?.active;
		const participant = this.#output?.participant;
		if (!driver || !participant?.monitor) return;
		const reject = (cause: "route" | "input" | "enrollment" | "owner" | "socket" | "proof") => {
			this.diagnostics.emit(`voice.hold.${cause}`);
			return false;
		};
		const check = () => {
			if (!this.#running || this.#output?.active !== driver || driver.signal.aborted) return reject("route");
			if (!driver.muted || driver.inputRequested) return reject("input");
			if (!this.#rejoin && !this.#proof.enrolled) return reject("enrollment");
			if (!this.#ownerRoom || this.#awaitingOwner) return reject("owner");
			if (!participant.hold && this.#socket?.readyState !== WebSocket.OPEN) return reject("socket");
			return true;
		};
		let attempt: AbortSignal | undefined;
		const interrupt = () => {
			attempt = undefined;
			if (this.#held) this.#retireRoom();
		};
		participant.monitor(driver.signal, {
			pageIndependent: () => this.canReattach(participant),
			check,
			hold: () => {
				if (!check()) return false;
				if (!this.#proof.hold()) return reject("proof");
				this.forget?.();
				this.#transcripts.clear();
				this.#interruption.reset();
				this.#freshInput = true;
				this.#talking.clear();
				this.#sentences.clear();
				this.#muteCurrent("connection lost");
				return check();
			},
			verify: async (signal) => {
				if (attempt || !check() || signal?.aborted || !this.#held) return false;
				attempt = signal;
				signal?.addEventListener("abort", interrupt, { once: true, signal: driver.signal });
				return (await this.#verifyRoom(signal)) && !signal?.aborted;
			},
			release: () => {
				if (!check() || this.#socket?.readyState !== WebSocket.OPEN) throw Error("Room lost");
				const view = this.#currentView();
				if (view) this.#prime(view, "on return");
				else this.#baseline = undefined;
				this.#proof.release();
				attempt?.removeEventListener("abort", interrupt);
				attempt = undefined;
				if (this.#rejoin) {
					this.#rejoin = undefined;
					this.#sendEnds();
					this.voiceChanged();
				}
			},
		});
	}
	setOutputParticipant(participant: OutputParticipant | null | undefined) {
		if (this.#output?.participant === participant && this.#output !== null) return;
		this.stop("route");
		this.#output =
			participant &&
			new ManagedMedia(participant, {
				revoked: () => {
					this.forget?.();
					this.stop("driver");
				},
				captured: (id) => this.deviceObserver?.captured(id),
				stalled: () => this.#cancelSpeech("audio blocked"),
				inputReady: (trace) => {
					this.#firstSend = trace;
				},
				trace: () => {
					const sink = this.diagnostics.capture();
					return (code) => {
						if (isDiagnosticCode(code)) sink(code);
					};
				},
				transport: () => ({
					online: this.#socket?.readyState === WebSocket.OPEN,
					owner: !!this.#ownerRoom,
					awaiting: this.#awaitingOwner,
				}),
			});
	}
	get outputReady() {
		const output = this.#output;
		const state = output?.participant.continuity?.state;
		return output !== null && (!state || state === "live" || (state === "held" && !!output?.active && !this.#held));
	}
	canReattach(participant: OutputParticipant | null | undefined) {
		if (
			!this.#running ||
			this.#devicePhase !== "active" ||
			!this.#ownerRoom ||
			this.#awaitingOwner ||
			this.#socket?.readyState !== WebSocket.OPEN
		)
			return false;
		if (this.#output === undefined) return participant === undefined;
		const output = this.#output;
		return (
			!!output?.active &&
			output.participant === participant &&
			!output.active.signal.aborted &&
			this.outputReady &&
			this.#proof.enrolled &&
			!this.#held
		);
	}
	get managed() {
		return !!this.#output;
	}
	async probeInput() {
		if (!this.outputReady || document.hidden) throw new DOMException("Voice unavailable", "InvalidStateError");
		if (this.#output) return this.#output.probe(this.selectedInput);
		const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
		for (const track of stream.getTracks()) track.stop();
	}
	prepareOutput(trusted: boolean) {
		if (!this.#running) this.#output?.prepare(trusted);
	}
	cancelPreparation() {
		if (!this.#running) this.#output?.cancel();
	}
	#running = false;
	#capture?: AbortController;
	readonly #media: VoiceMedia;
	#driver?: DuplexDriver;
	#stoppedMuted = false;
	#speaks = true;
	/** When the microphone's levels were last taken, and last logged while quiet. */
	#levelsTaken = 0;
	#quietLogged = 0;
	#socket: WebSocket | undefined;
	#reconnect: ReturnType<typeof setTimeout> | undefined;
	#wakeLock: WakeLockSentinel | undefined;
	/** The view subscribed to, and how to end the subscription. */
	#view: Watchable<ConversationView | null> | undefined;
	#unsubscribe: (() => void) | undefined;
	#heardTimer: ReturnType<typeof setTimeout> | undefined;
	#errorTimer: ReturnType<typeof setTimeout> | undefined;
	readonly #bargeInDetector = new BargeInDetector(targetSttSampleRate);
	readonly #resampler = new Pcm16kResampler();
	readonly #interruption = new Interruption({
		state: () => {
			const chat = this.#chat();
			return {
				// Dictating, the run is stopped once the message goes (`PendingTranscripts`), not by its first words.
				busy: this.#busy && this.#speaks,
				speaking: this.#speaking(),
				echoing: this.#speaking() || Date.now() - this.#spokeAt < ECHO_TAIL_MS,
				chatMode: chat?.chatMode ?? false,
				agentName: chat?.agentName,
				said: () => this.#recentAnswers(),
				sounded: () => this.#sounded,
			};
		},
		cutSpeech: () => this.#muteCurrent("barge-in", true),
		stopRun: () => {
			const chat = this.#chat();
			if (chat) this.#transcripts.stopping(chat.stop());
		},
		dropStream: () => {
			this.#bargeInDetector.resetStreaming();
			if (!this.muted) this.#send({ type: "reset" });
			this.#update();
		},
		release: ({ text, stopped }) => this.#deliver(text, stopped),
		log: (message) => this.#log(message),
	});
	/** When the agent's speech last started or ended playing (its echo's tail is measured from it). */
	#spokeAt = 0;
	/** The sentences asked of the room lately, with when (the echo check's words). */
	readonly #spoken: { text: string; at: number }[] = [];
	/** The sentences played lately, and when: from their first audio on (`isShortEcho`). */
	readonly #sounded: { id: string; text: string; from: number; to: number | undefined }[] = [];
	/** pibot's `ignoreMicUntil`. */
	#ignoreMicUntil = 0;
	#busy = false;
	/** A tool runs now (`pi.live`'s tool round): the face works. */
	#working = false;
	/** Each sentence asked for, by its utterance id, until it was said. */
	readonly #sentences = new Map<string, string>();
	#userSpeaking = false;
	/** Answers never to read: those present when voice mode started, finished ones, and those talked over. */
	readonly #skip = new Set<string>();
	readonly #chunkers = new Map<string, SpeechChunker>();
	/** Taken from the view when voice mode starts, or from its first view when it had none then. */
	#baseline: Baseline | undefined;
	/** Utterances asked for (the owner's) or started in the room, and not ended, with their give-up timers. */
	readonly #outstanding = new Map<string, ReturnType<typeof setTimeout>>();
	/** The owner's sentences not yet sent to the room (MAX_IN_ROOM are there), in order. */
	readonly #unsent: { id: string; text: string }[] = [];
	/** Each utterance's sample rate, from its `tts_start`. */
	readonly #rates = new Map<string, number>();
	/** Answers (by key) whose speech this browser no longer plays: talked over, tapped, superseded. */
	readonly #silenced = new Set<string>();
	/** The next sentence number per answer (the owner's utterance IDs). */
	readonly #sentenceIndex = new Map<string, number>();
	/** The room's people, and who of them is talking now. */
	#members = new Map<string, RoomMember>();
	readonly #talking = new Set<string>();
	#me: string | undefined;
	/** This person's pause before an utterance ends (seconds), sent to the room. */
	#ends: UtteranceEnd | undefined;

	#duplexEvent(event: DuplexEvent) {
		switch (event.type) {
			case "input":
				return this.#microphone(event.samples, event.rate);
			case "reference":
				return this.#bargeInDetector.handlePlaybackAudio(event.samples, event.rate);
			case "changed":
				this.deviceObserver?.changed();
				return this.#update();
			case "log":
				return this.#log(event.message);
			case "ignore-until":
				this.#ignoreMicUntil = event.value;
				return;
			case "speech":
				// Speech starting or ending: its echo may still be heard for a moment after.
				this.#spokeAt = Date.now();
				return this.#update();
			case "level":
				this.level = event.value;
				return;
			case "muted":
				this.#bargeInDetector.discardInput();
				this.#resampler.reset();
				this.#interruption.endInput();
				this.#userSpeaking = false;
				return;
			case "error":
				return this.#fail(microphoneError(event.error));
			case "ready":
				if (!this.audioBlocked) return;
				this.audioBlocked = false;
				this.#clearError();
				return this.#update();
			case "blocked":
				return this.#blockAudio();
		}
	}

	readonly #transcripts = new PendingTranscripts({
		target: () => this.#chat(),
		busy: () => this.#busy,
		log: (message) => this.#log(message),
		onError: (message) => this.#report(message),
		onChange: () => this.#update(),
	});
	readonly #client = Math.random().toString(36).slice(2, 8);
	#logs: LogBatch["events"] = [];
	#dropped = 0;
	#logTimer: ReturnType<typeof setTimeout> | undefined;
	#flushing = false;
	#checkRoom?: () => void;
	readonly #onHide = (event: Event): void => {
		this.diagnostics.emit(
			event.type === "pagehide" ? "voice.hide.exit" : document.hidden ? "voice.hide" : "voice.hide.return",
		);
		if (event.type === "pagehide" && this.#output?.participant?.continuity) {
			this.forget?.();
			this.stop("pagehide");
			return;
		}
		this.#driver?.dispatch({ type: "visibility", pagehide: event.type === "pagehide" });
		if (document.visibilityState === "hidden") {
			this.#flush();
			return;
		}
		// Back (the screen unlocked, the app in front again): the wake lock was let go while hidden, and the audio
		// may have been suspended.
		if (!this.#running) return;
		this.#log("page visible again");
		this.#checkRoom?.();
		void this.#lockScreen();
	};

	/**
	 * `chat` is asked for the conversation's current reference each time (it is replaced after a server restart).
	 * `producer`: this browser has the answers read aloud and sets the room's voice (the owner's); everyone else only
	 * hears them.
	 */
	constructor(
		room: VoiceRoom,
		chat: () => VoiceChat | undefined,
		settings: () => VoiceSettings,
		onChange: () => void,
		producer: () => boolean,
		sendLog?: (batch: LogBatch) => Promise<void>,
		media: VoiceMedia = localMedia,
	) {
		this.#room = room;
		this.#chat = chat;
		this.#settings = settings;
		this.#onChange = onChange;
		this.#producer = producer;
		this.#sendLog = sendLog;
		this.#media = media;
	}

	/**
	 * Goes over to the conversation its first words made, while it runs: what is answered there is read from the first
	 * word on. The room stays until its connection ends, so what is being said now isn't cut.
	 */
	moveTo({ room, chat, settings, onChange }: VoicePlace): void {
		this.#log("over to the new session");
		this.#room = room;
		this.#chat = chat;
		this.#settings = settings;
		this.#onChange = onChange;
		this.#baseline = { entry: -1, live: undefined };
		this.rebind();
		this.#update();
	}

	/** The people of the room talking now (not this one), by name. */
	get talking(): string[] {
		return [...this.#talking].map((id) => this.#members.get(id)?.name ?? id);
	}

	/** What ends this person's utterances: the room is told, for the next one on. */
	setEnds(ends: UtteranceEnd): void {
		this.#ends = ends;
		this.#sendEnds();
	}

	/** Whether the microphone may hear the agent: as the room was last told what ends an utterance. */
	#echoes = false;
	#echoTimer: ReturnType<typeof setTimeout> | undefined;

	#sendEnds(): void {
		if (this.#ends !== undefined) this.#send({ type: "vad", ...endNow(this.#ends, this.#echoes) });
	}

	/** The room is told again when the agent's speech begins, and a moment after it ended (`endNow`). */
	#followSpeech(): void {
		clearTimeout(this.#echoTimer);
		const left = this.#spokeAt + ECHO_END_MS - Date.now();
		const heard = this.#speaking() || left > 0;
		if (heard && !this.#speaking()) this.#echoTimer = setTimeout(() => this.#followSpeech(), left + 10);
		if (heard === this.#echoes) return;
		this.#echoes = heard;
		if (this.#ends?.turn) this.#sendEnds();
	}

	/** The room's voice changed (the owner's choice): the room is told. */
	voiceChanged(): void {
		if (this.#reads()) this.#sendConfig();
	}

	/** Whether answers are read aloud: voice mode, or else dictation. */
	get speaks(): boolean {
		return this.#speaks;
	}

	/** Voice mode or dictation, for its next start. */
	set speaks(speaks: boolean) {
		if (!this.#running) this.#speaks = speaks;
	}

	/** Whether this browser has the answers read aloud. */
	#reads(): boolean {
		return this.#speaks && this.#producer();
	}

	get running(): boolean {
		return this.#running;
	}

	get #playing() {
		return this.#driver?.speaking ?? false;
	}

	get inputRequested() {
		return this.#driver?.inputRequested ?? !this.#stoppedMuted;
	}

	/** The room hears this person, even if the agent is speaking too. */
	get userSpeaking(): boolean {
		return this.#userSpeaking && !this.muted;
	}

	/** The microphone is muted: this person stays in the room and hears it, but sends nothing. */
	get muted(): boolean {
		return this.#driver?.muted ?? this.#stoppedMuted;
	}

	/**
	 * Mutes or unmutes the microphone (voice mode stays on). Muting lets the room finish what it heard of an
	 * unfinished utterance.
	 */
	setMuted(muted: boolean): void {
		if (this.#held && !muted) return;
		this.diagnostics.emit(muted ? "voice.manual-mute" : "voice.manual-return");
		this.#driver?.dispatch({ type: "mute", muted });
	}

	/** Transcripts held back until the conversation is reachable again. */
	get waiting(): number {
		return this.#transcripts.waiting;
	}

	/** Starts listening; call from a user gesture (microphone permission, audio playback). */
	async start({ duplex = false, trusted = false, muted = false, inputId = this.selectedInput } = {}): Promise<void> {
		if (!this.outputReady || this.#devicePhase !== "stopped") return;
		const capture = new AbortController();
		this.#capture = capture;
		this.#running = true;
		this.error = undefined;
		this.audioBlocked = false;
		this.#phaseChanged("starting");
		this.diagnostics.emit("voice.start");
		this.#stoppedMuted = false;
		this.#set("connecting");
		this.#baseline = undefined;
		this.#skip.clear();
		const view = this.#currentView();
		if (view) this.#prime(view, "at start");
		this.#log(`start: view ${view ? "present" : "absent"}`);
		addEventListener("pagehide", this.#onHide);
		document.addEventListener("visibilitychange", this.#onHide);
		try {
			const media = this.#output === undefined ? this.#media : this.#output;
			if (!media) throw new DOMException("Audio unavailable", "InvalidStateError");
			const driver = media.openDuplex(capture.signal);
			this.#driver = driver;
			if (this.#output) {
				this.#output.inputId = inputId;
				this.#output.startMuted = muted;
				if (duplex && !document.hidden) {
					this.#output.active?.prepare(trusted);
					this.deviceObserver?.refresh();
				}
			}
			await driver.start(
				{
					emit: (event) => {
						if (!capture.signal.aborted) this.#duplexEvent(event);
					},
					online: () => this.#socket?.readyState === WebSocket.OPEN,
				},
				duplex,
				muted,
			);
			if (capture.signal.aborted) return;
			this.#monitor();
			await this.#lockScreen();
		} catch (error) {
			if (!capture.signal.aborted) this.#fail(microphoneError(error, !!inputId));
			return;
		}
		if (capture.signal.aborted) return;
		this.rebind();
		this.#connect();
		this.#driver?.dispatch({ type: "check" });
	}

	stop(
		cause:
			| "route"
			| "pagehide"
			| "driver"
			| "proof"
			| "message"
			| "socket"
			| "room"
			| "authority"
			| "requested"
			| "other"
			| "removed"
			| "button"
			| "unmount" = "requested",
	): void {
		this.cancelPreparation();
		if (!this.#running) return;
		this.diagnostics.emit(`voice.stop.${cause}`);
		this.diagnostics.emit("voice.stop");
		this.#log("stop");
		this.#running = false;
		clearTimeout(this.#echoTimer);
		this.#echoes = false;
		this.#release();
		this.error = undefined;
		this.audioBlocked = false;
		this.#set("off");
		this.#flush();
	}

	/** Follows the conversation's current reference: call when it changes. */
	rebind(): void {
		if (!this.#running) return;
		// What waits goes through the new reference.
		if (this.#transcripts.size > 0) void this.#transcripts.flush();
		const chat = this.#chat();
		const view = chat?.view;
		if (view === this.#view) return;
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		this.#view = view;
		this.#busy = false;
		this.#log(view ? "conversation attached" : "conversation detached");
		if (chat !== undefined && view !== undefined)
			this.#unsubscribe = follow(
				view,
				chat.run,
				(value) => this.#onView(value),
				(why) => {
					// The next rebind follows it again.
					this.#view = undefined;
					this.#report(`Conversation unavailable: ${why}`);
				},
			);
		this.#update();
	}

	/** Whether an answer is being read (asked for or playing): a tap on the orb then calls `interrupt()`. */
	get reading(): boolean {
		return this.#running && this.#speaking();
	}

	/** Stops reading the answers known so far; voice mode stays on, and the agent keeps working. */
	interrupt(): void {
		if (!this.#speaking()) return;
		this.#log("tapped: speech stopped");
		this.#muteCurrent("tap");
		this.#update();
	}

	/** Resumes blocked audio; call from a user gesture (a tap on the orb). */
	unblock(): void {
		if (this.#held) return;
		this.#driver?.dispatch({ type: "unblock" });
	}

	#releaseCapture() {
		this.#capture?.abort();
		this.#capture = undefined;
		this.#stoppedMuted = this.muted;
		this.#driver = undefined;
	}

	#release(): void {
		this.#transcripts.clear();
		if (this.#held) this.forget?.();
		this.#proof.end();
		this.#rejoin?.resolve(false);
		this.#rejoin = undefined;
		this.#freshInput = false;
		this.#ownerRoom = undefined;
		this.#awaitingOwner = false;
		this.#checkRoom = undefined;
		this.#phaseChanged("stopping");
		if (this.managed) this.#releaseCapture();
		clearTimeout(this.#reconnect);
		clearTimeout(this.#heardTimer);
		clearTimeout(this.#errorTimer);
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		this.#view = undefined;
		this.#socket?.close();
		this.#socket = undefined;
		this.#cancelSpeech("voice mode off");
		if (this.#capture) this.#releaseCapture();
		this.deviceObserver?.captured();
		void this.#wakeLock?.release().catch(() => {});
		this.#wakeLock = undefined;
		this.#skip.clear();
		this.#chunkers.clear();
		this.#silenced.clear();
		this.#sentenceIndex.clear();
		this.#members.clear();
		this.#talking.clear();
		this.#baseline = undefined;
		this.#userSpeaking = false;
		this.#busy = false;
		this.#bargeInDetector.resetStreaming();
		this.#interruption.reset();
		this.#resampler.reset();
		this.heard = undefined;
		this.level = 0;
		removeEventListener("pagehide", this.#onHide);
		this.#phaseChanged("stopped");
		document.removeEventListener("visibilitychange", this.#onHide);
	}

	/** Keeps the screen on while voice mode runs (where the browser can): a locked phone stops the microphone. */
	async #lockScreen(): Promise<void> {
		if (this.#wakeLock !== undefined && !this.#wakeLock.released) return;
		const lock = await navigator.wakeLock?.request("screen").catch(() => undefined);
		if (!this.#running) {
			void lock?.release().catch(() => {});
			return;
		}
		this.#wakeLock = lock;
		this.#log(lock ? "screen wake lock held" : "no screen wake lock");
	}

	#fail(message: string): void {
		this.diagnostics.emit("voice.stop.capture");
		console.error(`[voice] ${message}`);
		this.#log(`failed: ${message}`);
		this.#flush();
		this.#running = false;
		this.#release();
		this.error = message;
		this.lastError = { message, at: Date.now() };
		this.#set("error");
	}

	/** Shows `message` (for a few seconds unless `sticky`) and logs it. */
	#report(message: string, sticky = false): void {
		console.error(`[voice] ${message}`);
		this.#log(`error: ${message}`);
		this.#flush();
		this.error = message;
		this.lastError = { message, at: Date.now() };
		clearTimeout(this.#errorTimer);
		if (!sticky)
			this.#errorTimer = setTimeout(() => {
				if (this.error !== message) return;
				this.error = undefined;
				this.#update();
			}, ERROR_MS);
		this.#update();
	}

	#clearError(): void {
		if (this.audioBlocked) return;
		clearTimeout(this.#errorTimer);
		this.error = undefined;
	}

	/** Audio cannot play (or the microphone not run): what is queued is dropped rather than waited for. */
	#blockAudio(): void {
		if (!this.managed) {
			this.#log("audio blocked");
			this.#cancelSpeech("audio blocked");
		}
		this.audioBlocked = true;
		this.#report("Audio is blocked: tap anywhere", true);
	}

	#connect(): void {
		const capture = this.#capture;
		const release = this.#driver?.policyGuard();
		const onForbidden = () => {
			if (capture !== this.#capture) return;
			if (this.#output) return this.stop("authority");
			this.#ownerRoom = undefined;
			release?.();
		};
		void this.#room.address(onForbidden).then(
			(address) => {
				if (this.#running && capture === this.#capture && this.#socket === undefined) this.#open(address);
			},
			(error: unknown) => {
				if (!this.#running || capture !== this.#capture) return;
				this.#phaseChanged("reconnecting");
				this.#report(`Voice room unavailable: ${messageOf(error)}; trying again`, true);
				this.#reconnect = setTimeout(() => this.#running && this.#connect(), 2000);
			},
		);
	}

	#open(address: string): void {
		const trace = this.diagnostics.capture();
		trace("voice.dial");
		// Dictation needs no speech model (`bridge.ts`).
		const quiet = this.#speaks ? "" : `${address.includes("?") ? "&" : "?"}quiet=1`;
		const socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}${address}${quiet}`);
		socket.binaryType = "arraybuffer";
		this.#socket = socket;
		this.#firstSend = trace;
		this.#proof = new RoomProof();
		socket.onopen = () => {
			if (this.#socket !== socket) return;
			trace("voice.open");
			this.#log("room socket open");
			this.#update();
		};
		let welcomed = false;
		socket.onmessage = (event) => {
			if (this.#socket !== socket || socket.readyState !== WebSocket.OPEN) return;
			if (event.data instanceof ArrayBuffer) {
				if (!this.#held) this.#onAudio(new Uint8Array(event.data));
				return;
			}
			try {
				if (typeof event.data === "string" && event.data.startsWith(prefix)) {
					const enrolled = this.#proof.enrolled || this.#held;
					if (!this.#proof.receive(event.data.slice(prefix.length))) {
						if (enrolled) this.stop("proof");
					} else if (this.#rejoin && this.#proof.hold()) {
						this.#rejoin.resolve(this.#proof.verify(socket));
					}
					return;
				}
				const message = JSON.parse(String(event.data)) as RoomEvent;
				if (this.#held && message.type !== "welcome" && !message.type.startsWith("member_")) return;
				if (message.type === "welcome") {
					if (welcomed) {
						this.diagnostics.emit("voice.welcome.duplicate");
						return this.#denyReturn();
					}
					welcomed = true;
				}
				this.#onEvent(message);
				if (message.type === "welcome" && this.#ownerRoom && this.#output?.participant?.monitor)
					this.#proof.enroll(socket);
			} catch (error) {
				if (this.#held) return this.stop("message");
				console.error("[voice] bad room event", error);
			}
		};
		socket.onerror = () => {
			if (this.#socket !== socket) return;
			if (this.#holdRoom() || !this.#running) return;
			if (this.#held) return this.stop("socket");
			this.#proof.end();
			console.error("[voice] speech service socket error");
			this.diagnostics.emit("voice.room.error");
			this.#log("socket error");
		};
		const closed = (event: Pick<CloseEvent, "code" | "reason">) => {
			if (this.#socket !== socket || !this.#running) return;
			this.#checkRoom = undefined;
			this.diagnostics.emit(
				event.code === UNSET_CODE
					? "voice.unset"
					: event.code === 1008
						? "voice.room-close.policy"
						: "voice.room-close",
			);
			if (event.code === 1006) this.diagnostics.emit("voice.room-close.abnormal");
			else if (event.code === 1011) this.diagnostics.emit("voice.room-close.server");
			else if (event.code === 1000) this.diagnostics.emit("voice.room-close.normal");
			else if (event.code !== 1008 && event.code !== UNSET_CODE) this.diagnostics.emit("voice.room-close.other");
			this.#log(`socket closed: ${event.code} ${event.reason}`);
			if (event.code === 1006 && this.#holdRoom()) {
				this.#retireRoom();
				return;
			}
			if (!this.#running) return;
			if (this.#held || event.code === 1008) {
				this.forget?.();
				return this.stop("room");
			}
			this.#proof.end();
			this.#socket = undefined;
			this.#phaseChanged("reconnecting");
			this.#awaitingOwner = true;
			if (event.code !== 1006 && event.code !== 1011 && event.code !== UNSET_CODE) this.#ownerRoom = undefined;
			this.#driver?.dispatch({ type: "disconnect", forbidden: event.code === 1008 });
			this.#userSpeaking = false;
			this.#forgetUtterances();
			this.#bargeInDetector.resetStreaming();
			this.#talking.clear();
			// What the room was saying ends with it (a new socket gets the current utterance in its welcome).
			this.#cancelSpeech("room disconnected", false, false);
			// The bridge refusing for want of a speech service (1013, `bridge.ts`) says so, and is asked again less often:
			// it lasts until someone sets the token.
			const unset = event.code === UNSET_CODE;
			const code = event.code && event.code !== 1000 && event.code !== 1005 ? ` (${event.code})` : "";
			const why = event.reason === "" ? "" : `: ${event.reason}`;
			this.#report(unset ? event.reason : `Speech service disconnected${code}${why}; reconnecting`, true);
			this.#reconnect = setTimeout(() => this.#running && this.#connect(), unset ? UNSET_RETRY_MS : 2000);
		};
		socket.onclose = closed;
		this.#checkRoom = () => {
			if (socket.readyState !== WebSocket.CLOSED) return;
			setTimeout(() => closed({ code: 1006, reason: "" }), 0);
		};
	}

	/** Sends `command` to the room (dropped while it is not connected). */
	#send(command: RoomCommand): void {
		if (this.#held) return;
		if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(command));
	}

	/** The owner's voice for the room. */
	#sendConfig(): void {
		const { voice, speed, language } = this.#settings();
		this.#send({
			type: "config",
			...(voice ? { voice } : {}),
			speed,
			...(language ? { language } : {}),
		});
	}

	/** A binary room frame: the agent's speech, or someone's microphone. */
	#onAudio(frame: Uint8Array): void {
		const audio = parseRoomFrame(frame);
		if (!audio) return;
		if (!this.#speaks) return;
		if (audio.kind === HUMAN_AUDIO)
			this.#driver?.dispatch({ type: "human", id: audio.id, pcm: audio.pcm, rate: HUMAN_RATE });
		else if (audio.kind === AGENT_AUDIO && this.#outstanding.has(audio.id) && !this.#isSilenced(audio.id)) {
			this.#sounds(audio.id);
			this.#driver?.dispatch({ type: "agent", pcm: audio.pcm, rate: this.#rates.get(audio.id) });
		}
	}

	/** The first audio of a sentence arrived: notes when it will sound. */
	#sounds(id: string): void {
		if (this.#sounded.some((one) => one.id === id)) return;
		const text = this.#sentences.get(id);
		if (text === undefined) return;
		this.#sounded.push({ id, text, from: Date.now() + (this.#driver?.leftMs ?? 0), to: undefined });
		if (this.#sounded.length > SPOKEN_KEPT) this.#sounded.shift();
	}

	/** The answer an utterance ID belongs to (`<answer>-<index>`), if it is one of ours. */
	#isSilenced(id: string): boolean {
		const dash = id.lastIndexOf("-");
		return dash > 0 && this.#silenced.has(id.slice(0, dash));
	}

	#denyReturn() {
		if (this.#held || this.#proof.enrolled) return this.stop("authority");
		this.#proof.end();
		this.#ownerRoom = undefined;
		this.#awaitingOwner = true;
		this.#output?.active?.dispatch({ type: "deny" });
	}

	#onEvent(event: RoomEvent): void {
		if (
			this.#freshInput &&
			(event.type === "final" ||
				event.type === "interim" ||
				event.type === "speech_end" ||
				(event.type === "speech_start" && this.muted))
		)
			return;
		if (event.type === "welcome") {
			this.diagnostics.emit("voice.welcome");
			if (
				typeof event.room !== "string" ||
				!event.room ||
				!validMember(event.you) ||
				event.you.role !== "owner" ||
				typeof event.you.connectionId !== "string" ||
				!event.you.connectionId ||
				!Array.isArray(event.members)
			) {
				this.diagnostics.emit("voice.welcome.unverified");
				this.#denyReturn();
				return;
			}
			const members = new Map<string, RoomMember>();
			for (const member of event.members) {
				if (!validMember(member) || members.has(member.id)) {
					this.diagnostics.emit("voice.welcome.unverified");
					this.#denyReturn();
					return;
				}
				members.set(member.id, member);
			}
			const self = members.get(event.you.id);
			if (self?.role !== "owner" || self.connections !== event.you.connections) {
				this.diagnostics.emit("voice.welcome.unverified");
				this.#denyReturn();
				return;
			}
			const same = event.room === this.#ownerRoom && event.you.id === this.#me;
			const returning = this.#awaitingOwner && same;
			if ((this.#rejoin || (this.#awaitingOwner && this.#ownerRoom)) && !same) {
				this.stop("authority");
				return;
			}
			if (this.#ownerRoom && !same) {
				this.diagnostics.emit("voice.welcome.unverified");
				this.#output?.active?.dispatch({ type: "deny" });
			}
			const first = !this.#ownerRoom;
			const driver = this.#output?.active;
			this.#ownerRoom = event.room;
			this.#phaseChanged("active");
			this.#awaitingOwner = false;
			this.#log(`welcome: room ${event.room} as ${event.you.id}, ${event.members.length} members`);
			this.#clearError();
			this.#me = event.you.id;
			this.#members = members;
			if (this.#rejoin) return;
			if (first && this.#output?.startMuted && this.muted) this.#driver?.dispatch({ type: "mute", muted: true });
			this.#sendEnds();
			if (this.#reads()) this.#sendConfig();
			// Joined mid-utterance: its remaining audio follows.
			if (event.current) this.#onSpeechStart(event.current);
			if (returning) {
				this.diagnostics.emit("voice.welcome.verified");
				this.#output?.active?.dispatch({ type: "return" });
			}
			if ((first || returning) && driver && !driver.signal.aborted && driver === this.#output?.active && !this.#held)
				driver.roomReady?.();
		} else if (event.type === "member_joined" || event.type === "member_updated" || event.type === "member_left") {
			const { member } = event;
			if (!validMember(member, event.type === "member_left")) {
				this.diagnostics.emit("voice.room-close.authority");
				this.#denyReturn();
				return;
			}
			if (member.id === this.#me && (event.type !== "member_updated" || member.role !== "owner")) {
				this.diagnostics.emit("voice.room-close.authority");
				this.#denyReturn();
			}
			if (event.type === "member_left") {
				this.#members.delete(member.id);
				this.#talking.delete(member.id);
			} else this.#members.set(member.id, member);
		} else if (event.type === "config") this.#log(`room voice ${event.voice} ${event.speed}`);
		else if (event.type === "vad")
			this.#log(
				`${this.#ends?.turn ? "sent when it sounds finished, at most after" : "pause before sending:"} ${event.silence} s`,
			);
		else if (event.type === "speak_ack") {
			if (event.duplicate) this.#log(`sentence ${event.id}: already said (another tab)`);
		} else if (event.type === "tts_start") this.#onSpeechStart(event);
		else if (event.type === "tts_done") this.#onSpeechEnd(event.id, event.cancelled ? "cancelled" : "done");
		else if (event.type === "tts_error") {
			this.#report(`Speech failed: ${event.message}`);
			this.#onSpeechEnd(event.id, "failed");
		} else if (event.type === "talking") {
			if (event.participant === this.#me) return;
			if (event.on) this.#talking.add(event.participant);
			else this.#talking.delete(event.participant);
		} else if (event.type === "speech_start") {
			this.#log(`speech_start${this.#speaking() ? " (while speaking)" : ""}`);
			if (!this.muted) this.#freshInput = false;
			this.#userSpeaking = !this.muted;
			this.#interruption.speechStart();
		} else if (event.type === "speech_end") {
			// The next utterance may start before this one's final arrives: speaking follows the VAD, not the finals.
			this.#log("speech_end");
			this.#userSpeaking = false;
		} else if (event.type === "interim") {
			this.#log(`interim: ${event.text.length} chars, decoded in ${event.ms} ms`);
			this.#interruption.interim(event.text);
		} else if (event.type === "error") {
			if (event.id !== undefined) this.#onSpeechEnd(event.id, "failed");
			// Frames over the room's rate are dropped there; worth a log line, not an alarm.
			if (event.code === "mic_rate") this.#log(`room: ${event.message}`);
			else this.#report(event.message);
		} else if (event.type === "final") {
			const text = event.text.trim();
			this.#log(`final: ${text.length} chars, decoded in ${event.ms} ms${event.why ? `; ${event.why}` : ""}`);
			// Words, or nothing: noise and the agent's own speech heard back are never sent; a final the next utterance
			// already follows waits for it (interruption.ts).
			const message = this.#interruption.final(text, event.unfinished, event.silence);
			if (message.text) this.#deliver(message.text, message.stopped);
		}
		this.#update();
	}

	/** Forgets the utterances in progress; what was held of them is still this person's message. */
	#forgetUtterances(): void {
		const held = this.#interruption.reset();
		if (held.text) this.#deliver(held.text, held.stopped);
	}

	/** A final transcript with words: a stop command, or this person's message. */
	#deliver(text: string, stopped: boolean): void {
		this.#hear(text);
		// "Stop" whose interim already stopped the agent is still a stop, not a message.
		if (isStopCommand(text) && (stopped || this.#busy || this.#speaking())) {
			this.#log("stop command: stopping");
			this.#muteCurrent("stop command");
			void this.#chat()
				?.stop()
				.then(({ restored }) =>
					this.#log(restored.length > 0 ? `stopped; ${restored.length} queued message(s) withdrawn` : "stopped"),
				)
				.catch((error: unknown) => this.#report(`Stop failed: ${messageOf(error)}`));
			return;
		}
		const chat = this.#chat();
		const message = voiceMessage(text, chat?.chatMode ?? false, chat?.agentName);
		// What Pi was saying is superseded by a message for Pi (in chat mode, people talking with each other leave Pi
		// be).
		if (message.interrupts) this.#muteCurrent("new message");
		// Talking to Pi interrupts, as in a conversation: a busy run is stopped before the first such message (unless
		// its words stopped it already), so it is answered now. Work handed to a doer subagent keeps going.
		this.#transcripts.push(message.text, message.interrupts && !stopped);
	}

	#hear(text: string): void {
		this.heard = text;
		clearTimeout(this.#heardTimer);
		this.#heardTimer = setTimeout(() => {
			this.heard = undefined;
			this.#update();
		}, HEARD_MS);
	}

	/** The phase as pibot's detector knows it (its robot phases). */
	#bargeInPhase(): BargeInPhase {
		return bargeInPhase({
			hearing: this.#userSpeaking || this.#bargeInDetector.isStreaming(),
			playing: this.#playing,
		});
	}

	#firstSend?: DiagnosticSink;
	/** pibot's sendMicAudio. */
	#microphone(input: Float32Array, sampleRate: number): void {
		// Muted: nothing is sent, and the barge-in detector neither buffers nor listens.
		if (this.muted || this.#held) {
			if (!this.#playing) this.level = 0;
			return;
		}
		if (!this.#playing) {
			let sum = 0;
			for (const sample of input) sum += sample * sample;
			this.level = Math.min(1, Math.sqrt(sum / input.length) * 8);
		}
		const socket = this.#socket;
		if (!this.#running || this.#awaitingOwner || socket?.readyState !== WebSocket.OPEN) return;
		const pcm = this.#resampler.push(input, sampleRate);
		this.#interruption.tick();
		const phase = this.#bargeInPhase();
		const barge = this.#bargeInDetector.observeMic(input, sampleRate, pcm, phase, this.#playing);
		this.#logLevels();
		if (barge.triggered) {
			const metrics = barge.metrics
				? ` rms=${barge.metrics.micRms.toFixed(4)} floor=${this.#bargeInDetector.floor.toFixed(4)} residual=${barge.metrics.residualRatio.toFixed(3)}`
				: "";
			this.#log(`barge-in during ${phase}: metrics${metrics}`);
			this.#startBargeInStream(socket, barge.preroll ?? new Int16Array());
			return;
		}
		if (
			this.#bargeInDetector.isStreaming() ||
			(Date.now() >= this.#ignoreMicUntil && this.#bargeInDetector.shouldStreamMicNormally(phase))
		) {
			socket.send(pcm as Int16Array<ArrayBuffer>);
			this.#sentInput();
		}
	}

	#sentInput() {
		this.#firstSend?.("voice.send");
		this.#firstSend = undefined;
	}

	/**
	 * pibot's startBargeInStream, except that nothing stops yet: the speaker streams from a second before while the
	 * agent goes on speaking, and only words the room hears interrupt (interruption.ts).
	 */
	#startBargeInStream(socket: WebSocket, preroll: Int16Array): void {
		this.#interruption.trigger();
		this.#ignoreMicUntil = 0;
		// The room takes microphone frames of at most 16000 bytes: the second of preroll goes in parts.
		for (let at = 0; at < preroll.length; at += MAX_MIC_SAMPLES)
			socket.send(preroll.slice(at, Math.min(preroll.length, at + MAX_MIC_SAMPLES)));
		if (preroll.length) this.#sentInput();
		this.#log("barge-in candidate: forwarded mic preroll");
		this.#update();
	}

	/**
	 * What the agent may be saying now or said a moment ago (to tell its echo from the speaker): the latest answers'
	 * text, and the sentences asked of the room lately (an answer cut or older than the latest two included).
	 */
	#recentAnswers(): string[] {
		const view = this.#currentView();
		const answers = view
			? responses(view)
					.slice(-2)
					.map((answer) => answer.text)
			: [];
		const since = Date.now() - SPOKEN_KEPT_MS;
		return [...answers, ...this.#spoken.filter((one) => one.at >= since).map((one) => one.text)];
	}

	#onView(view: ConversationView | null): void {
		if (!view || this.#held) return;
		const live = view.docs["pi.live"] as
			| { run?: unknown; tools?: { status?: string; result?: unknown }[] }
			| undefined;
		this.#busy = Boolean(live?.run);
		this.#working = (live?.tools ?? []).some((slot) => slot.result === undefined);
		// Only answers that start after voice mode did are read, and only by the owner's browser (the room says them).
		if (!this.#baseline) this.#prime(view, "on the first view");
		if (!this.#reads()) {
			this.#update();
			return;
		}
		const baseline = this.#baseline;
		for (const answer of responses(view)) {
			if (this.#skip.has(answer.key)) continue;
			if (
				baseline &&
				(answer.key === baseline.live || (answer.entry !== undefined && answer.entry <= baseline.entry))
			) {
				remember(this.#skip, answer.key);
				continue;
			}
			let chunker = this.#chunkers.get(answer.key);
			if (!chunker) {
				chunker = new SpeechChunker();
				this.#chunkers.set(answer.key, chunker);
				this.#log(`answer ${answer.key}: new${answer.entry === undefined ? "" : ` (entry ${answer.entry})`}`);
			}
			const sentences = chunker.push(answer.text, answer.done || answer.closed);
			for (const sentence of sentences) this.#enqueue(answer.key, sentence);
			if (sentences.length > 0 || answer.done)
				this.#log(`answer ${answer.key}: ${sentences.length} sentences queued${answer.done ? ", done" : ""}`);
			if (answer.done) {
				this.#chunkers.delete(answer.key);
				this.#sentenceIndex.delete(answer.key);
				remember(this.#skip, answer.key);
			}
		}
		this.#endStreamWhenDone();
		this.#update();
	}

	#prime(view: ConversationView, when: string): void {
		const baseline = baselineOf(view);
		this.#baseline = baseline;
		const old = responses(view).length;
		this.#log(
			`primed ${when}: ${old} answers present, up to entry ${baseline.entry}${baseline.live ? `, streaming ${baseline.live}` : ""}`,
		);
	}

	#currentView(): ConversationView | null {
		try {
			return this.#chat()?.view?.value ?? null;
		} catch {
			// The reference is not live.
			return null;
		}
	}

	/** Stops reading, and never reads the rest of the answers known so far. */
	#muteCurrent(reason: string, bargeIn = false): void {
		if (this.#speaking() || this.#chunkers.size > 0)
			this.#log(`muted (${reason}): ${[...this.#chunkers.keys()].join(", ") || "the queue"}`);
		for (const key of this.#chunkers.keys()) {
			remember(this.#skip, key);
			remember(this.#silenced, key);
		}
		this.#chunkers.clear();
		let view: ConversationView | null = null;
		try {
			view = this.#view?.value ?? null;
		} catch {
			// The reference ended; its answers are skipped once it is back (they are known by then).
		}
		for (const answer of view ? responses(view) : []) {
			remember(this.#skip, answer.key);
			remember(this.#silenced, answer.key);
		}
		// What plays now, too (a guest may not know its answer yet).
		for (const id of this.#outstanding.keys()) {
			const dash = id.lastIndexOf("-");
			if (dash > 0) remember(this.#silenced, id.slice(0, dash));
		}
		this.#cancelSpeech(reason, bargeIn);
	}

	#speaking(): boolean {
		return this.#playing || this.#outstanding.size > 0 || this.#unsent.length > 0;
	}

	/** Has the room say the `answer`'s next sentence (the owner's), under its stable ID. */
	#enqueue(answer: string, text: string): void {
		const index = this.#sentenceIndex.get(answer) ?? 0;
		this.#sentenceIndex.set(answer, index + 1);
		const id = `${answer}-${index}`;
		// The room drops commands while it reconnects: a sentence asked for then is lost, not waited for (120 s).
		if (this.#socket?.readyState !== WebSocket.OPEN) {
			this.#log(`sentence ${id}: room not connected, skipped`);
			return;
		}
		this.#unsent.push({ id, text });
		this.#sentences.set(id, text);
		this.#sendSentences();
		this.#update();
	}

	/** Sends waiting sentences while the room holds fewer than MAX_IN_ROOM of them. */
	#sendSentences(): void {
		while (this.#outstanding.size < MAX_IN_ROOM) {
			const next = this.#unsent.shift();
			if (!next) return;
			const { id, text } = next;
			this.#expect(id);
			this.#send({ type: "speak", id, text });
			this.#spoken.push({ text, at: Date.now() });
			if (this.#spoken.length > SPOKEN_KEPT) this.#spoken.splice(0, this.#spoken.length - SPOKEN_KEPT);
			this.#log(`sentence ${id}: ${text.length} chars, asked`);
		}
	}

	/** An utterance to wait for (asked, or started in the room), given up if it never ends. */
	#expect(id: string): void {
		if (this.#outstanding.has(id)) return;
		this.#outstanding.set(
			id,
			setTimeout(() => {
				if (!this.#outstanding.has(id)) return;
				this.#log(`sentence ${id}: never ended; given up`);
				this.#onSpeechEnd(id, "failed");
			}, SPEAK_TIMEOUT_MS),
		);
	}

	#onSpeechStart({ id, voice, sampleRate }: { id: string; voice: string; sampleRate: number }): void {
		// Dictating, what the person's other tab has read aloud isn't heard here.
		if (!this.#speaks || this.#isSilenced(id)) return;
		this.#expect(id);
		this.#rates.set(id, sampleRate);
		this.saying = this.#sentences.get(id) ?? this.saying;
		this.#log(`sentence ${id}: start ${sampleRate} Hz`);
		if (!this.#playing) this.#driver?.dispatch({ type: "start", rate: sampleRate, voice });
		this.#update();
	}

	#onSpeechEnd(id: string, result: "done" | "cancelled" | "failed"): void {
		clearTimeout(this.#outstanding.get(id));
		const sounded = this.#sounded.find((one) => one.id === id);
		if (sounded) sounded.to = Date.now() + (this.#driver?.leftMs ?? 0);
		if (!this.#outstanding.delete(id)) return;
		this.#rates.delete(id);
		this.#sentences.delete(id);
		this.#log(`sentence ${id}: ${result}`);
		this.#driver?.sentenceArrived?.(this.#outstanding.size > 0 || this.#unsent.length > 0);
		if (this.#socket?.readyState === WebSocket.OPEN) this.#sendSentences();
		this.#endStreamWhenDone();
		this.#update();
	}

	/** Nothing more to say for now (no utterance pending, no answer still streaming): the stream ends as it plays out. */
	#endStreamWhenDone(): void {
		if (this.#outstanding.size > 0 || this.#unsent.length > 0 || this.#chunkers.size > 0 || !this.#playing) return;
		this.#driver?.dispatch({ type: "finish" });
	}

	/**
	 * pibot's cancelSpeech (and cancelSpeechForBargeIn): drops what is pending and what plays. The owner's also cancels
	 * the room's (everyone stops hearing it), unless only this browser's playback ends (`room` false).
	 */
	#cancelSpeech(reason: string, bargeIn = false, room = true): void {
		if (room && this.#producer() && this.#outstanding.size > 0) this.#send({ type: "cancel" });
		for (const timer of this.#outstanding.values()) clearTimeout(timer);
		this.#outstanding.clear();
		this.#unsent.length = 0;
		this.#rates.clear();
		this.#sentences.clear();
		this.#driver?.dispatch({ type: "cancel", reason, bargeIn });
	}

	/**
	 * The microphone's levels for the voice log, about once a second while the agent's speech plays or someone is louder
	 * than the floor (every ten seconds otherwise): raw RMS before any threshold, the floor and the level required, the
	 * residual ratio. Telling the speaker's level with and without the agent's speech apart shows whether the echo
	 * canceller swallows them, or the microphone is too quiet.
	 */
	#logLevels(): void {
		const now = Date.now();
		if (now - this.#levelsTaken < LEVELS_MS) return;
		this.#levelsTaken = now;
		const digits = (value: number) => value.toFixed(4);
		for (const levels of this.#bargeInDetector.takeLevels()) {
			const loud = levels.peakRms >= 2 * levels.floor;
			if (!levels.playing && !loud && now - this.#quietLogged < QUIET_LEVELS_MS) continue;
			if (!levels.playing) this.#quietLogged = now;
			const residual =
				levels.maxResidual === undefined
					? ""
					: `, residual at peak ${levels.residualAtPeak?.toFixed(2) ?? "?"} max ${levels.maxResidual.toFixed(2)}`;
			this.#log(
				`mic levels ${levels.playing ? "while the agent speaks" : "while listening"} (echo cancellation ${this.#driver?.echoCancellation ? "on" : "off"}): ${levels.frames} frames, rms peak ${digits(levels.peakRms)} mean ${digits(levels.meanRms)}, floor ${digits(levels.floor)}, level ${digits(levels.level)}, peak/floor ${(levels.peakRms / Math.max(levels.floor, 1e-6)).toFixed(1)}${residual}, ${levels.candidates} over both`,
			);
		}
	}

	/** A diagnostic event for the server's log (sent within 2 s, at once after an error). */
	#log(message: string): void {
		console.debug(`[voice] ${message}`);
		this.#logs.push({ t: Date.now(), message: message.slice(0, MAX_LOG_MESSAGE) });
		if (this.#logs.length > LOG_BUFFER) this.#dropped += this.#logs.splice(0, this.#logs.length - LOG_BUFFER).length;
		this.#logTimer ??= setTimeout(() => this.#flush(), LOG_FLUSH_MS);
	}

	#flush(): void {
		clearTimeout(this.#logTimer);
		this.#logTimer = undefined;
		if (this.#flushing || this.#logs.length === 0) return;
		if (this.#dropped > 0) {
			this.#logs.unshift({ t: Date.now(), message: `${this.#dropped} earlier events dropped` });
			this.#dropped = 0;
		}
		if (this.#sendLog === undefined) {
			this.#logs.splice(0);
			return;
		}
		// Over the voice connection while there is one: a request of its own may be refused, or never answered.
		if (this.#socket?.readyState === WebSocket.OPEN) {
			while (this.#logs.length > 0)
				this.#send({ type: "log", client: this.#client, events: this.#logs.splice(0, MAX_LOG_EVENTS / 2) });
			return;
		}
		const events = this.#logs.splice(0, MAX_LOG_EVENTS);
		this.#flushing = true;
		void this.#sendLog({ client: this.#client, events })
			.catch((error: unknown) => {
				console.debug("[voice] log not sent", error);
				// Kept for the next try (the server may be restarting).
				this.#logs.unshift(...events);
			})
			.finally(() => {
				this.#flushing = false;
				if (this.#logs.length > 0) this.#logTimer ??= setTimeout(() => this.#flush(), LOG_FLUSH_MS);
			});
	}

	#update(): void {
		if (!this.#running) return;
		this.#followSpeech();
		const phase: VoicePhase =
			this.#socket?.readyState !== WebSocket.OPEN
				? "connecting"
				: this.#playing
					? "speaking"
					: this.#userSpeaking
						? "hearing"
						: this.#outstanding.size > 0
							? "preparing"
							: this.#talking.size > 0
								? "talking"
								: this.#busy && this.#speaks
									? this.#working
										? "working"
										: "thinking"
									: "listening";
		// pibot: the detector's barge-in stream ends when the phase leaves "hearing".
		// A barge-in candidate streams while the agent speaks, until words confirm it or it is dropped.
		if (phase !== "hearing" && !this.#userSpeaking && !this.#interruption.pending)
			this.#bargeInDetector.resetStreaming();
		this.#set(phase);
	}

	#set(phase: VoicePhase): void {
		this.phase = phase;
		// The sentence said stays while it is said, and goes once the speech stops.
		if (phase !== "speaking" && phase !== "preparing") this.saying = undefined;
		this.#onChange();
	}
}
