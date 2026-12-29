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
// phones: the playback context is made and unlocked right after the microphone opened (never before it: see `start`),
// and coming back to the page (a locked screen, another app) takes the screen's wake lock again and resumes the audio,
// or asks for a tap where the browser holds it back. Added against echoes: the agent's own speech heard back is
// dropped also when its transcript arrives just after the speech ended, and when recognition heard it a little
// differently (`interruption.ts`, `isEcho`).

import { type Watchable, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { Action, ConversationView } from "@earendil-works/pi-roam/v1/web";
import { type DiagnosticSink, VoiceDiagnostics } from "../diagnostics.ts";
import { responses } from "./answers.ts";
import { BargeInDetector, type BargeInPhase, Pcm16kResampler } from "./barge-in.ts";
import type { DevicePhase } from "./devices.ts";
import { HeadsetDuplex, keepDuplex, requestDuplex } from "./duplex.ts";
import { DuplexTransition } from "./duplex-transition.ts";
import { ECHO_TAIL_MS, Interruption } from "./interruption.ts";
import { available, HeadsetActivation, observeMicrophone } from "./microphone.ts";
import { type OutputParticipant, OutputParticipation } from "./output.ts";
import { SpeechPlayback } from "./playback.ts";
import { bargeInPhase, echoCancellationFor } from "./policy.ts";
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
} from "./protocol.ts";
import { isStopCommand, SpeechChunker } from "./speech-text.ts";
import { PendingTranscripts, voiceMessage } from "./transcripts.ts";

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
export type VoiceChat = {
	readonly view: Watchable<ConversationView | null>;
	/** Chat mode is on: people talk with each other, Pi answers when addressed (`voiceMessage`). */
	readonly chatMode: boolean;
	/** What people call the agent ("Pi" unless the owner renamed it): "Claude, …" addresses it by voice. */
	readonly agentName: string;
	/** The page's `overlap` (`useAction`'s), through which the engine follows `view`. */
	readonly run: Action["overlap"];
	send(text: string, requestId: string): Promise<unknown>;
	/** Aborts the run (as the Stop button); the caller's queued inputs come back as text. */
	stop(): Promise<{ readonly restored: readonly string[] }>;
};

/** The voice (an ID of the speech server's), the speed and the language. */
export type VoiceSettings = { voice: string; speed: number; language?: string };

const targetSttSampleRate = 16000;
/** The room's largest microphone frame: 16000 bytes of PCM16. */
const MAX_MIC_SAMPLES = 8000;
type ExtendedMicAudioConstraints = MediaTrackConstraints & { latency?: ConstrainDouble };
/** pibot's microphone constraints; the echo canceller off for headphones (`echoCancellationFor`). */
const micAudioConstraints = (echoCancellation: boolean): ExtendedMicAudioConstraints => ({
	echoCancellation: { ideal: echoCancellation },
	noiseSuppression: { ideal: false },
	autoGainControl: { ideal: false },
	channelCount: { ideal: 1 },
	sampleRate: { ideal: 48000 },
	latency: { ideal: 0.02 },
});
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
/** How long `AudioContext.resume()` may take before the audio counts as blocked (it stays pending without a gesture). */
const RESUME_WAIT_MS = 1500;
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

/** A function, so that TypeScript does not keep a state narrowed across an `await`. */
const isRunning = (context: AudioContext): boolean => context.state === "running";

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Why voice mode could not start, in words that say what to do (the microphone's refusal, a page without https). */
export function microphoneError(error: unknown): string {
	const name = error instanceof Error || error instanceof DOMException ? error.name : "";
	if (name === "NotAllowedError" || name === "SecurityError")
		return "The microphone is not allowed: allow it for this site in the browser's settings, then tap again";
	if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone found";
	if (name === "NotReadableError") return "The microphone is in use by another app";
	if (typeof navigator !== "undefined" && navigator.mediaDevices === undefined)
		return "The microphone needs the page over https";
	return "The microphone could not start. Check the selected input and try again.";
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

	readonly #chat: () => VoiceChat | undefined;
	readonly #settings: () => VoiceSettings;
	readonly #onChange: () => void;
	readonly #room: VoiceRoom;
	readonly #producer: () => boolean;
	readonly #sendLog: ((batch: LogBatch) => Promise<void>) | undefined;
	readonly diagnostics = new VoiceDiagnostics();
	#running = false;
	#micStream: MediaStream | undefined;
	selectedInput = "";
	#inputId?: string;
	#devicePhase: DevicePhase = "stopped";
	get devicePhase() {
		return this.#devicePhase;
	}
	get capturedInput() {
		return this.#micStream?.getAudioTracks()[0]?.getSettings()?.deviceId;
	}
	deviceObserver?: { refresh(): void; changed(): void; captured(id?: string): void };
	#phaseChanged(phase: DevicePhase) {
		if (this.#devicePhase === phase) return;
		this.#devicePhase = phase;
		this.deviceObserver?.changed();
	}
	readonly #output = new OutputParticipation();
	setOutputParticipant(participant: OutputParticipant | undefined) {
		this.#output.set(participant);
	}
	prepareOutput(trusted: boolean) {
		if (!this.#running) this.#output.begin(trusted, true);
	}
	cancelPreparation() {
		if (!this.#running) this.#output.cancel();
	}

	#restoreAudio: (() => void) | undefined;
	/** Whether the microphone runs with the browser's echo canceller (off while the output is headphones). */
	#echoCancellation = true;
	/** The microphone being reopened for another output, so device changes reopen it one after another. */
	#reopening: Promise<void> = Promise.resolve();
	/** When the microphone's levels were last taken, and last logged while quiet. */
	#levelsTaken = 0;
	#quietLogged = 0;
	#micAudioContext: AudioContext | undefined;
	#micSource: MediaStreamAudioSourceNode | undefined;
	#micProcessor: ScriptProcessorNode | undefined;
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
				busy: this.#busy,
				speaking: this.#speaking(),
				echoing: this.#speaking() || Date.now() - this.#spokeAt < ECHO_TAIL_MS,
				chatMode: chat?.chatMode ?? false,
				agentName: chat?.agentName,
				said: () => this.#recentAnswers(),
			};
		},
		cutSpeech: () => this.#muteCurrent("barge-in", true),
		stopRun: () => {
			const chat = this.#chat();
			if (chat) this.#transcripts.stopping(chat.stop());
		},
		dropStream: () => {
			this.#bargeInDetector.resetStreaming();
			if (!this.#muted) this.#send({ type: "reset" });
			this.#update();
		},
		log: (message) => this.#log(message),
	});
	/** When the agent's speech last started or ended playing (its echo's tail is measured from it). */
	#spokeAt = 0;
	/** The sentences asked of the room lately, with when (the echo check's words). */
	readonly #spoken: { text: string; at: number }[] = [];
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
	#ownerRoom?: string;
	#awaitingOwner = false;
	/** The microphone is muted (each start begins unmuted). */
	#muted = false;
	#deviceMuted = false;
	#capture = 0;
	#unobserve?: () => void;
	readonly #activation = new HeadsetActivation();
	#joining = false;
	/** This person's pause before an utterance ends (seconds), sent to the room. */
	#pause: number | undefined;
	readonly #playback = new SpeechPlayback({
		beforeResume: () => this.#output.beforeResume(false),
		log: (message) => this.#log(message),
		setMicInputBlockedUntil: (time) => {
			this.#ignoreMicUntil = time;
		},
		onSpeakingChange: () => {
			// Speech starting or ending: its echo may still be heard for a moment after.
			this.#spokeAt = Date.now();
			this.#update();
		},
		onPlaybackAudio: (samples, sampleRate) => this.#bargeInDetector.handlePlaybackAudio(samples, sampleRate),
		onLevel: (level) => {
			this.level = level;
		},
		onStalled: (context) => {
			this.#log(`speech stalled: ${this.#describe(context)}`);
			if (this.#running) this.#blockAudio();
		},
		onContextState: (context) => {
			if (this.#retained?.headset && !isRunning(context)) this.#releaseDuplex();
			if (String(context.state) === "interrupted") this.#cancelReturn();
			this.#log(`playback context ${this.#describe(context)}`);
			if (this.#running && context.state === "running" && this.audioBlocked) {
				this.audioBlocked = false;
				this.#clearError();
				this.#update();
			}
		},
	});
	readonly #transcripts = new PendingTranscripts({
		target: () => this.#chat(),
		busy: () => this.#busy,
		log: (message) => this.#log(message),
		onError: (message) => this.#report(message),
		onChange: () => this.#update(),
	});
	readonly #onDevices = (): void => {
		this.#followOutput();
	};
	readonly #client = Math.random().toString(36).slice(2, 8);
	#logs: LogBatch["events"] = [];
	#dropped = 0;
	#logTimer: ReturnType<typeof setTimeout> | undefined;
	#flushing = false;
	#switch?: { start: number; returned: boolean };
	readonly #onHide = (event: Event): void => {
		this.diagnostics.emit(
			event.type === "pagehide" ? "voice.hide.exit" : document.hidden ? "voice.hide" : "voice.hide.return",
		);
		if (event.type === "pagehide") {
			this.#switch = undefined;
			this.#headset.cancel();
		} else if (document.hidden && (!this.#switch || this.#switch.returned))
			this.#switch = { start: Date.now(), returned: false };
		this.#transition.hidden(event.type !== "pagehide" && document.hidden);
		if (event.type === "pagehide" && this.#retained) this.#releaseDuplex();
		if (!this.#joining || event.type === "pagehide") this.#cancelReturn();
		if (document.visibilityState === "hidden") {
			this.#flush();
			return;
		}
		// Back (the screen unlocked, the app in front again): the wake lock was let go while hidden, and the audio
		// may have been suspended.
		if (!this.#running) return;
		if (this.#switch) this.#switch.returned = true;
		this.#log("page visible again");
		void this.#lockScreen();
		this.#checkContext(this.#micAudioContext);
		this.#checkContext(this.#playback.existingContext);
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
	) {
		this.#room = room;
		this.#chat = chat;
		this.#settings = settings;
		this.#onChange = onChange;
		this.#producer = producer;
		this.#sendLog = sendLog;
	}

	/** The people of the room talking now (not this one), by name. */
	get talking(): string[] {
		return [...this.#talking].map((id) => this.#members.get(id)?.name ?? id);
	}

	/** This person's "Pause before sending" (seconds of silence that end an utterance): the room is told. */
	setPause(seconds: number): void {
		this.#pause = seconds;
		this.#sendPause();
	}

	#sendPause(): void {
		if (this.#pause !== undefined) this.#send({ type: "vad", silence: this.#pause });
	}

	/** The room's voice changed (the owner's choice): the room is told. */
	voiceChanged(): void {
		if (this.#producer()) this.#sendConfig();
	}

	get running(): boolean {
		return this.#running;
	}

	readonly #headset = new HeadsetDuplex();
	readonly #transition = new DuplexTransition(() => this.#restorePolicy());
	#retained?: ReturnType<typeof keepDuplex>;

	#endRetention() {
		this.#retained?.lifetime.abort();
		this.#retained = undefined;
	}

	readonly #trackMuted = () => {
		this.diagnostics.emit("voice.track-alone.signal");
		const held = this.#retained;
		if (held) {
			if (!held.expectMute || !held.valid()) return this.#releaseDuplex();
			held.expectMute = false;
			return;
		}
		if (!this.#restoreAudio) return;
		const track = this.#micStream?.getAudioTracks()[0],
			lease = this.#output.attached();
		if (lease) this.#headset.mute(track, this.#restoreAudio, lease, false);
		this.#transition.muted(track, lease);
	};

	readonly #releaseDuplex = () => {
		this.diagnostics.emit("voice.release-policy");
		if (this.#retained) {
			this.#endRetention();
			this.#cancelReturn();
		}
		this.#headset.cancel();
		this.#restorePolicy();
	};
	#restorePolicy() {
		this.#transition.clear();
		this.#restoreAudio?.();
		this.#restoreAudio = undefined;
	}

	#followTrack(stream: MediaStream): void {
		const track = stream.getAudioTracks()[0];
		if (!track || track.readyState !== "live" || track.muted || !track.enabled) this.#releaseDuplex();
		track?.addEventListener("ended", this.#releaseDuplex);
		track?.addEventListener("mute", this.#trackMuted);
	}

	#unfollowTrack(): void {
		this.#headset.cancel();
		this.#transition.hidden(false);
		const track = this.#micStream?.getAudioTracks()[0];
		track?.removeEventListener("ended", this.#releaseDuplex);
		track?.removeEventListener("mute", this.#trackMuted);
	}

	#cancelReturn() {
		this.#activation.cancel();
		if (this.#joining) {
			this.diagnostics.emit("voice.cancel-return");
			this.#disconnectInput();
			this.#update();
		}
	}

	readonly #device = (muted: boolean) => {
		this.diagnostics.emit(muted ? "voice.device-mute" : "voice.activate");
		if (!this.#running) return;
		this.#cancelReturn();
		if (muted) {
			if (!this.#muted || this.#deviceMuted) {
				this.#setMuted(true, true);
			}
			return;
		}
		const track = this.#micStream?.getAudioTracks()[0];
		const trace = this.diagnostics.capture();
		if (!this.#deviceMuted || !track) {
			trace("voice.activate.ineligible");
			return;
		}
		if (this.#micAudioContext?.state !== "running") {
			trace("voice.context-gap.action");
			return;
		}
		if (this.#awaitingOwner || !this.#ready()) trace("voice.transport-gap.action");
		if ((this.#awaitingOwner || !this.#ready()) && !this.#ownerRoom) return;
		const lease = this.#output.attached();
		this.#activation.pair(
			track,
			lease,
			(valid) => {
				if (
					!this.#deviceMuted ||
					!this.#running ||
					this.#micAudioContext?.state !== "running" ||
					this.#output.attached() !== lease ||
					track !== this.#micStream?.getAudioTracks()[0]
				) {
					this.#miss("track", trace);
					trace("voice.cancel-return.stale");
					return this.#activation.cancel();
				}
				if (this.#awaitingOwner || !this.#ready()) {
					trace("voice.transport-gap.track");
					trace("voice.activate.wait-room");
					return;
				}
				if (lease && !this.#restoreAudio) this.#restoreAudio = this.#headset.take(track);
				this.#connectInput(
					() => valid() && this.#output.attached() === lease && track === this.#micStream?.getAudioTracks()[0],
					trace,
				);
			},
			trace,
		);
	};

	#miss(edge: "action" | "track" | "processor", trace = this.diagnostics.capture()) {
		if (this.#micAudioContext?.state !== "running") trace(`voice.context-gap.${edge}`);
		if (this.#socket?.readyState !== WebSocket.OPEN) trace(`voice.transport-gap.${edge}`);
	}
	#ready() {
		return this.#running && this.#micAudioContext?.state === "running" && this.#socket?.readyState === WebSocket.OPEN;
	}

	#disconnectInput() {
		this.#joining = false;
		const processor = this.#micProcessor;
		this.#micProcessor = undefined;
		if (processor) {
			processor.onaudioprocess = null;
			processor.disconnect();
		}
		this.#micSource?.disconnect();
		this.#micSource = undefined;
	}

	#connectInput(authorized?: () => boolean, trace = this.diagnostics.capture()) {
		const context = this.#micAudioContext,
			stream = this.#micStream;
		if (!stream || !context) return;
		this.#disconnectInput();
		try {
			const source = context.createMediaStreamSource(stream);
			this.#micSource = source;
			const processor = context.createScriptProcessor(1024, 1, 1);
			this.#micProcessor = processor;
			this.#joining = !!authorized;
			if (authorized) trace("voice.admit.joining");
			let first = true;
			this.#firstSend = trace;
			processor.onaudioprocess = (event) => {
				if (processor !== this.#micProcessor || !this.#running) return;
				if (authorized) {
					if (this.#deviceMuted && this.#ownerRoom && this.#socket?.readyState !== WebSocket.OPEN) {
						trace("voice.transport-gap.processor");
						this.#disconnectInput();
						return;
					}
					if (
						(this.#retained && !this.#retained.valid()) ||
						!this.#ready() ||
						!authorized() ||
						!available(this.#micStream?.getAudioTracks()[0])
					) {
						this.#miss("processor", trace);
						trace("voice.cancel-return.processor");
						if (this.#retained) this.#releaseDuplex();
						else this.#cancelReturn();
						return;
					}
					this.#endRetention();
					this.#joining = false;
					authorized = undefined;
					this.#activation.cancel();
					this.#deviceMuted = false;
					this.#muted = false;
					this.#log("microphone unmuted");
					trace("voice.commit");
					this.#update();
				}
				if (this.#muted || processor !== this.#micProcessor || !available(this.#micStream?.getAudioTracks()[0]))
					return;
				if (first) {
					first = false;
					trace("voice.admit");
				}
				const input = event.inputBuffer.getChannelData(0);
				this.#microphone(input, event.inputBuffer.sampleRate);
			};
			source.connect(processor);
			processor.connect(context.destination);
			if (this.#joining) this.#update();
		} catch (error) {
			this.#fail(microphoneError(error));
		}
	}

	get inputRequested() {
		return !this.#muted || this.#joining;
	}

	/** The room hears this person, even if the agent is speaking too. */
	get userSpeaking(): boolean {
		return this.#userSpeaking && !this.#muted;
	}

	/** The microphone is muted: this person stays in the room and hears it, but sends nothing. */
	get muted(): boolean {
		return this.#muted;
	}

	/**
	 * Mutes or unmutes the microphone (voice mode stays on). Muting lets the room finish what it heard of an
	 * unfinished utterance.
	 */
	setMuted(muted: boolean): void {
		this.diagnostics.emit(muted ? "voice.manual-mute" : "voice.manual-return");
		this.#setMuted(muted, false);
	}

	#setMuted(muted: boolean, headset: boolean) {
		if (!this.#running) return;
		if (muted) {
			this.#activation.cancel();
			this.#deviceMuted = headset;
			this.#disconnectInput();
			this.#endRetention();
			const track = this.#micStream?.getAudioTracks()[0];
			const lease = this.#output.attached();
			if (track && this.#restoreAudio && this.#ready())
				this.#retained = keepDuplex(this.#restoreAudio, track, this.#releaseDuplex, lease, headset);
			if (!this.#retained && !this.#headset.playing) {
				if (headset && lease && this.#ready()) {
					this.#headset.mute(track, this.#restoreAudio, lease, true);
					this.#headset.playback();
					this.#restorePolicy();
				} else this.#releaseDuplex();
			}
			if (this.#muted) {
				this.#update();
				return;
			}
			this.#muted = true;
			this.#log("microphone muted");
		} else if (!this.#muted) return;

		if (muted) {
			this.#bargeInDetector.discardInput();
			this.#resampler.reset();
			this.#interruption.endInput();
			this.#userSpeaking = false;
		} else {
			const track = this.#micStream?.getAudioTracks()[0];
			if (!available(track)) return;
			if (!document.hidden && this.#micAudioContext?.state === "suspended") {
				this.unblock();
				return;
			}
			if (!this.#ready()) return;
			this.#headset.cancel();
			if (!document.hidden && !this.#restoreAudio) this.#restoreAudio = requestDuplex();
			this.#activation.cancel();
			const lease = this.#output.attached();
			this.#connectInput(
				() =>
					!lease?.aborted && this.#output.attached() === lease && track === this.#micStream?.getAudioTracks()[0],
			);
			return;
		}
		this.#update();
	}

	/** Transcripts held back until the conversation is reachable again. */
	get waiting(): number {
		return this.#transcripts.waiting;
	}

	/** Starts listening; call from a user gesture (microphone permission, audio playback). */
	async start({ duplex = false, trusted = false, inputId = this.selectedInput } = {}): Promise<void> {
		if (this.#devicePhase !== "stopped") return;
		this.#inputId = inputId || undefined;
		const capture = ++this.#capture;
		this.#running = true;
		this.#phaseChanged("starting");
		const trace = this.diagnostics.capture();
		trace("voice.start");
		this.error = undefined;
		this.audioBlocked = false;
		this.#muted = false;
		this.#set("connecting");
		this.#baseline = undefined;
		this.#skip.clear();
		const view = this.#currentView();
		if (view) this.#prime(view, "at start");
		this.#log(`start: view ${view ? "present" : "absent"}`);
		addEventListener("pagehide", this.#onHide);
		document.addEventListener("visibilitychange", this.#onHide);
		try {
			if (duplex && !document.hidden) {
				this.#output.cancel();
				this.#restoreAudio = requestDuplex();
				this.#output.begin(trusted);
				this.deviceObserver?.refresh();
			} else this.#restoreAudio = this.#output.takeDuplex();
			// pibot's startRecognition, with the echo canceller; headphones turn it off right after (`#followOutput`).
			this.#echoCancellation = true;
			const micStream = await this.#openMicrophone(true);
			if (!this.#running || capture !== this.#capture) {
				for (const track of micStream.getTracks()) track.stop();
				return;
			}
			this.#micStream = micStream;
			this.#followTrack(micStream);
			this.deviceObserver?.captured(this.capturedInput);
			this.#unobserve = observeMicrophone(this.#device);
			trace(this.#unobserve ? "voice.wire" : "voice.wire.absent");
			const micAudioContext = new AudioContext();
			this.#micAudioContext = micAudioContext;
			if (!this.#muted) this.#connectInput();
			if (!this.#running) return;
			// The playback context only now, after the microphone opened, as p2 does: made before it, Android's and iOS's
			// echo cancellation leave the agent's speech in the microphone (the output opens outside the call's audio
			// mode). Still within the tap's activation where the permission was given before: unlocked now; else the
			// audio waits for the next tap (`audioBlocked`).
			this.#playback.unlock();
			const output = this.#playback.existingContext;
			if (output)
				this.#output.attach(output, () =>
					this.#running && capture === this.#capture && this.muted && this.#playback.existingContext === output
						? this.#headset.playbackSignal
						: undefined,
				);

			this.#log(`local STT started: ${micAudioContext.state}`);
			// A suspended microphone context stops the microphone (its processor no longer runs).
			micAudioContext.onstatechange = () => {
				this.diagnostics.emit(isRunning(micAudioContext) ? "voice.mic.running" : "voice.mic.not-running");
				this.#log(`mic context ${micAudioContext.state}`);
				if (!isRunning(micAudioContext)) {
					if (this.#retained?.headset) this.#releaseDuplex();
					else this.#cancelReturn();
				}
				this.#checkContext(micAudioContext);
			};
			// Where the sound goes (labels are readable once the microphone is allowed), now and on every change.
			this.#followOutput();
			navigator.mediaDevices.addEventListener("devicechange", this.#onDevices);
			await this.#lockScreen();
		} catch (error) {
			if (capture === this.#capture) this.#fail(microphoneError(error));
			return;
		}
		if (!this.#running || capture !== this.#capture) return;
		this.rebind();
		this.#connect();
		this.#checkContext(this.#micAudioContext);
	}

	stop(): void {
		this.cancelPreparation();
		if (!this.#running) return;
		this.diagnostics.emit("voice.stop");
		this.#log("stop");
		this.#running = false;
		this.#transcripts.clear();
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
		this.#log("unblock tapped");
		const mic = this.#micAudioContext;
		const canResume =
			!this.#muted ||
			(!document.hidden && mic?.state === "suspended" && available(this.#micStream?.getAudioTracks()[0]));
		const output = this.#playback.existingContext;
		for (const context of [
			output && this.#output.beforeResume(true) ? output : undefined,
			canResume ? mic : undefined,
		])
			void context
				?.resume()
				.catch(() => {})
				.then(() => this.#checkContext(context));
	}

	/** Ends samples played without voice mode: closes the playback context. */
	endSamples(): void {
		if (this.#running) return;
		this.#playback.close();
	}

	#release(): void {
		this.#phaseChanged("stopping");
		this.#switch = undefined;
		this.#output.cancel();
		this.#unfollowTrack();
		this.#releaseDuplex();
		this.#capture++;
		this.#ownerRoom = undefined;
		this.#awaitingOwner = false;
		this.#activation.cancel();
		this.#unobserve?.();
		this.#unobserve = undefined;
		this.#deviceMuted = false;
		clearTimeout(this.#reconnect);
		clearTimeout(this.#heardTimer);
		clearTimeout(this.#errorTimer);
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		this.#view = undefined;
		this.#socket?.close();
		this.#socket = undefined;
		this.#cancelSpeech("voice mode off");
		this.#playback.close();
		this.#disconnectInput();
		for (const track of this.#micStream?.getTracks() ?? []) track.stop();
		this.#micStream = undefined;
		this.#inputId = undefined;
		this.deviceObserver?.captured();
		if (this.#micAudioContext) this.#micAudioContext.onstatechange = null;
		void this.#micAudioContext?.close().catch(() => {});
		this.#micAudioContext = undefined;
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
		document.removeEventListener("visibilitychange", this.#onHide);
		navigator.mediaDevices?.removeEventListener("devicechange", this.#onDevices);
		this.#phaseChanged("stopped");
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

	/** A context that does not run is resumed if it can be; else the audio counts as blocked. */
	#checkContext(context: AudioContext | undefined): void {
		if (!context || !this.#running) return;
		if (isRunning(context)) {
			if (!this.audioBlocked) return;
			const playback = this.#playback.existingContext;
			if (this.#micAudioContext && !isRunning(this.#micAudioContext)) return;
			if (playback && !isRunning(playback)) return;
			this.audioBlocked = false;
			this.#clearError();
			this.#update();
			return;
		}
		if (context === this.#micAudioContext && this.#muted) return;
		const pending = this.#switch?.returned ? undefined : this.#switch;
		void this.#resume(context).then((running) => {
			if (
				!running &&
				this.#running &&
				!isRunning(context) &&
				((context === this.#micAudioContext && !this.#muted) || context === this.#playback.existingContext)
			)
				this.#blockAudio(context, pending !== undefined && pending === this.#switch);
		});
	}

	/** Whether `context` runs, resuming it if it can (without a gesture `resume()` may stay pending). */
	async #resume(context: AudioContext): Promise<boolean> {
		if (isRunning(context)) return true;
		if (context === this.#playback.existingContext && !this.#output.beforeResume(false)) {
			if (!this.#switch?.returned && this.#canWait())
				await new Promise<void>((resolve) => setTimeout(resolve, RESUME_WAIT_MS));
			return isRunning(context);
		}
		const started = performance.now();
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			context.resume().catch(() => {}),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, RESUME_WAIT_MS);
			}),
		]);
		clearTimeout(timer);
		this.#log(`resume: ${context.state} after ${Math.round(performance.now() - started)} ms`);
		return isRunning(context);
	}

	#canWait(): boolean {
		if (
			!this.#output.attached() ||
			(!this.#restoreAudio && !this.#headset.playing) ||
			!this.#playback.speaking ||
			!this.#switch
		)
			return false;
		const elapsed = Date.now() - this.#switch.start;
		try {
			const session = (navigator as Navigator & { audioSession?: { type: string; state: string } }).audioSession;
			return (
				elapsed >= 0 &&
				elapsed < 12000 &&
				(session?.type === "play-and-record" || this.#headset.playing) &&
				session?.state === "active" &&
				navigator.mediaSession?.playbackState !== "paused"
			);
		} catch {
			return false;
		}
	}
	/** Audio cannot play (or the microphone not run): a playing answer may survive a brief switch. */
	#blockAudio(context?: AudioContext, switching = false): void {
		this.#log("audio blocked");
		const output = this.#playback.existingContext;
		if (
			!switching ||
			!context ||
			context !== this.#micAudioContext ||
			!output ||
			!isRunning(output) ||
			!this.#canWait()
		)
			this.#cancelSpeech("audio blocked");
		this.audioBlocked = true;
		this.#report("Audio is blocked: tap anywhere", true);
	}

	#connect(): void {
		const capture = this.#capture;
		const duplex = this.#restoreAudio;
		const onForbidden = () => {
			if (capture !== this.#capture) return;
			this.#ownerRoom = undefined;
			this.#cancelReturn();
			if (duplex === this.#restoreAudio) this.#releaseDuplex();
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
		const socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}${address}`);
		socket.binaryType = "arraybuffer";
		this.#socket = socket;
		this.#firstSend = trace;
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
				this.#onAudio(new Uint8Array(event.data));
				return;
			}
			try {
				const message = JSON.parse(String(event.data)) as RoomEvent;
				if (message.type === "welcome") {
					if (welcomed) {
						this.diagnostics.emit("voice.welcome.duplicate");
						return this.#denyReturn();
					}
					welcomed = true;
				}
				this.#onEvent(message);
			} catch (error) {
				console.error("[voice] bad room event", error);
			}
		};
		socket.onerror = () => {
			if (this.#socket !== socket) return;
			console.error("[voice] speech service socket error");
			this.diagnostics.emit("voice.room.error");
			this.#log("socket error");
		};
		socket.onclose = (event) => {
			if (this.#socket !== socket || !this.#running) return;
			this.diagnostics.emit(
				event.code === UNSET_CODE
					? "voice.unset"
					: event.code === 1008
						? "voice.room-close.policy"
						: "voice.room-close",
			);
			this.#log(`socket closed: ${event.code} ${event.reason}`);
			this.#socket = undefined;
			this.#phaseChanged("reconnecting");
			this.#awaitingOwner = true;
			if (event.code !== 1006 && event.code !== 1011 && event.code !== UNSET_CODE) this.#ownerRoom = undefined;
			if (this.#ownerRoom && this.#deviceMuted && this.#activation.pending) {
				this.diagnostics.emit("voice.activate.wait-room");
				if (this.#joining) this.#disconnectInput();
			} else {
				this.#cancelReturn();
				this.#headset.cancel();
				if (event.code === 1008 || this.#retained) this.#releaseDuplex();
			}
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
	}

	/** Sends `command` to the room (dropped while it is not connected). */
	#send(command: RoomCommand): void {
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
		if (audio.kind === HUMAN_AUDIO) this.#playback.pushHumanAudio(audio.id, audio.pcm, HUMAN_RATE);
		else if (audio.kind === AGENT_AUDIO && this.#outstanding.has(audio.id) && !this.#isSilenced(audio.id))
			this.#playback.pushPcmAudio(audio.pcm, this.#rates.get(audio.id));
	}

	/** The answer an utterance ID belongs to (`<answer>-<index>`), if it is one of ours. */
	#isSilenced(id: string): boolean {
		const dash = id.lastIndexOf("-");
		return dash > 0 && this.#silenced.has(id.slice(0, dash));
	}

	#denyReturn() {
		this.#ownerRoom = undefined;
		this.#awaitingOwner = true;
		this.#cancelReturn();
	}

	#onEvent(event: RoomEvent): void {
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
			if (this.#ownerRoom && !same) {
				this.diagnostics.emit("voice.welcome.unverified");
				this.#cancelReturn();
			}
			this.#ownerRoom = event.room;
			this.#phaseChanged("active");
			this.#awaitingOwner = false;
			this.#log(`welcome: room ${event.room} as ${event.you.id}, ${event.members.length} members`);
			this.#clearError();
			this.#me = event.you.id;
			this.#members = members;
			this.#sendPause();
			if (this.#producer()) this.#sendConfig();
			// Joined mid-utterance: its remaining audio follows.
			if (event.current) this.#onSpeechStart(event.current.id, event.current.sampleRate);
			if (returning) {
				this.diagnostics.emit("voice.welcome.verified");
				this.#activation.rejoin();
			}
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
		else if (event.type === "vad") this.#log(`pause before sending: ${event.silence} s`);
		else if (event.type === "speak_ack") {
			if (event.duplicate) this.#log(`sentence ${event.id}: already said (another tab)`);
		} else if (event.type === "tts_start") this.#onSpeechStart(event.id, event.sampleRate);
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
			this.#userSpeaking = !this.#muted;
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
			this.#log(`final: ${text.length} chars, decoded in ${event.ms} ms`);
			// Words, or nothing: noise and the agent's own speech heard back are never sent; a final the next utterance
			// already follows waits for it (interruption.ts).
			const message = this.#interruption.final(text);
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
			playing: this.#playback.speaking,
		});
	}

	#firstSend?: DiagnosticSink;
	/** pibot's sendMicAudio. */
	#microphone(input: Float32Array, sampleRate: number): void {
		// Muted: nothing is sent, and the barge-in detector neither buffers nor listens.
		if (this.#muted) {
			if (!this.#playback.speaking) this.level = 0;
			return;
		}
		if (!this.#playback.speaking) {
			let sum = 0;
			for (const sample of input) sum += sample * sample;
			this.level = Math.min(1, Math.sqrt(sum / input.length) * 8);
		}
		const socket = this.#socket;
		if (!this.#running || socket?.readyState !== WebSocket.OPEN) return;
		const pcm = this.#resampler.push(input, sampleRate);
		this.#interruption.tick();
		const phase = this.#bargeInPhase();
		const barge = this.#bargeInDetector.observeMic(input, sampleRate, pcm, phase, this.#playback.speaking);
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
			if (this.#firstSend) {
				this.#firstSend("voice.send");
				this.#firstSend = undefined;
			}
		}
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
		if (this.#firstSend && preroll.length) {
			this.#firstSend("voice.send");
			this.#firstSend = undefined;
		}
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
		if (!view) return;
		const live = view.docs["pi.live"] as
			| { run?: unknown; tools?: { status?: string; result?: unknown }[] }
			| undefined;
		this.#busy = Boolean(live?.run);
		this.#working = (live?.tools ?? []).some((slot) => slot.result === undefined);
		// Only answers that start after voice mode did are read, and only by the owner's browser (the room says them).
		if (!this.#baseline) this.#prime(view, "on the first view");
		if (!this.#producer()) {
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
			if (this.#producer()) for (const sentence of sentences) this.#enqueue(answer.key, sentence);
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
			return this.#chat()?.view.value ?? null;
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
		return this.#playback.speaking || this.#outstanding.size > 0 || this.#unsent.length > 0;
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

	#onSpeechStart(id: string, sampleRate: number): void {
		if (this.#isSilenced(id)) return;
		this.#expect(id);
		this.#rates.set(id, sampleRate);
		this.saying = this.#sentences.get(id) ?? this.saying;
		this.#log(`sentence ${id}: start ${sampleRate} Hz`);
		if (!this.#playback.speaking) this.#playback.startPcmStream(sampleRate);
		this.#update();
	}

	#onSpeechEnd(id: string, result: "done" | "cancelled" | "failed"): void {
		clearTimeout(this.#outstanding.get(id));
		if (!this.#outstanding.delete(id)) return;
		this.#rates.delete(id);
		this.#sentences.delete(id);
		this.#log(`sentence ${id}: ${result}`);
		if (this.#socket?.readyState === WebSocket.OPEN) this.#sendSentences();
		this.#endStreamWhenDone();
		this.#update();
	}

	/** Nothing more to say for now (no utterance pending, no answer still streaming): the stream ends as it plays out. */
	#endStreamWhenDone(): void {
		if (this.#outstanding.size > 0 || this.#unsent.length > 0 || this.#chunkers.size > 0 || !this.#playback.speaking)
			return;
		void this.#playback.finishPcmStream();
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
		if (bargeIn) this.#playback.cancelSpeechForBargeIn();
		else this.#playback.cancelSpeech(reason);
	}

	async #openMicrophone(echoCancellation: boolean): Promise<MediaStream> {
		const id = this.#inputId;
		const constraints = micAudioConstraints(echoCancellation);
		if (id) constraints.deviceId = { exact: id };
		const stream = await navigator.mediaDevices.getUserMedia({ audio: constraints, video: false });
		try {
			const [track] = stream.getAudioTracks();
			await track?.applyConstraints(constraints).catch(() => this.#log("mic constraint apply failed"));
			if (id && track?.getSettings().deviceId !== id)
				throw new DOMException("Selected input unavailable", "OverconstrainedError");
			return stream;
		} catch (error) {
			for (const track of stream.getTracks()) track.stop();
			throw error;
		}
	}
	/** Whether the default output wants the echo canceller (see `echoCancellationFor`); on when it cannot tell. */
	async #echoCancellationWanted(): Promise<boolean> {
		try {
			return echoCancellationFor(await navigator.mediaDevices.enumerateDevices());
		} catch {
			return true;
		}
	}

	/**
	 * Reopens the microphone when the output changed between headphones and speakers: the echo canceller is a property
	 * of the capture, which Chrome does not change on a running track. The new stream feeds the same processor; the
	 * old one stops once it is replaced.
	 */
	#followOutput(): void {
		const initial = this.#micProcessor;
		const current = () =>
			this.#running &&
			!this.#muted &&
			!document.hidden &&
			initial === this.#micProcessor &&
			available(this.#micStream?.getAudioTracks()[0]);
		if (!current()) return;
		this.#reopening = this.#reopening.then(async () => {
			const wanted = await this.#echoCancellationWanted();
			const context = this.#micAudioContext;
			const processor = this.#micProcessor;
			if (!current() || !context || !processor || wanted === this.#echoCancellation) return;
			if (this.#inputId) {
				const actual = this.#micStream?.getAudioTracks()[0]?.getSettings();
				if (actual?.deviceId === this.#inputId && actual.echoCancellation === wanted) {
					this.#echoCancellation = wanted;
					return;
				}
			}
			this.#log(
				`output ${wanted ? "is a speaker" : "is headphones"}: microphone echo cancellation ${wanted ? "on" : "off"}`,
			);
			let stream: MediaStream;
			try {
				stream = await this.#openMicrophone(wanted);
			} catch {
				this.#log("microphone reopen failed");
				return;
			}
			if (!current() || this.#micAudioContext !== context || this.#micProcessor !== processor) {
				for (const track of stream.getTracks()) track.stop();
				return;
			}
			const source = context.createMediaStreamSource(stream);
			source.connect(processor);
			this.#unfollowTrack();
			this.#micSource?.disconnect();
			for (const track of this.#micStream?.getTracks() ?? []) track.stop();
			this.#micSource = source;
			this.#micStream = stream;
			this.#followTrack(stream);
			this.deviceObserver?.captured(this.capturedInput);
			this.#echoCancellation = wanted;
		});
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
				`mic levels ${levels.playing ? "while the agent speaks" : "while listening"} (echo cancellation ${this.#echoCancellation ? "on" : "off"}): ${levels.frames} frames, rms peak ${digits(levels.peakRms)} mean ${digits(levels.meanRms)}, floor ${digits(levels.floor)}, level ${digits(levels.level)}, peak/floor ${(levels.peakRms / Math.max(levels.floor, 1e-6)).toFixed(1)}${residual}, ${levels.candidates} over both`,
			);
		}
	}

	#describe(context: AudioContext): string {
		const latency = (seconds: number | undefined) => (seconds === undefined ? "?" : Math.round(seconds * 1000));
		return `${context.state} ${context.sampleRate} Hz, latency ${latency(context.baseLatency)}+${latency(context.outputLatency)} ms`;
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
		const phase: VoicePhase =
			this.#socket?.readyState !== WebSocket.OPEN
				? "connecting"
				: this.#playback.speaking
					? "speaking"
					: this.#userSpeaking
						? "hearing"
						: this.#outstanding.size > 0
							? "preparing"
							: this.#talking.size > 0
								? "talking"
								: this.#busy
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
