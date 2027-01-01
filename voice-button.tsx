// Voice mode in a session's composer, beside Send: a microphone for whoever may send to the conversation's agent, while
// the speech server can be used, or can be set up on this machine (`voice-setup.tsx`: the first tap asks, then it
// downloads, then voice mode starts by itself). A tap turns voice mode on (the microphone's permission, the audio
// unlocked in that tap); on, it is an orb showing what voice mode does (listening, hearing you, the agent working,
// preparing speech, speaking) that pulses with the sound, beside a mute switch. A tap on the orb stops the speech while
// an answer is read, lets blocked audio play, else turns voice mode off. The state and an error are its label and
// title. Another conversation shows the active room and the option to move Voice there.

import { IconButton, Tooltip } from "@earendil-works/elanor-react";
import {
	type Context,
	contribute,
	type FacetHost,
	isChordError,
	type PiRoamPrincipal,
	reportError,
	type SessionId,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import {
	type Action,
	CloseIcon,
	type Held,
	Popover,
	useAction,
	useHeld,
	useHost,
	useLinks,
	useMe,
	useMessages,
	usePopup,
	useSheet,
	useWorkspace,
} from "@earendil-works/pi-roam/v1/web";
import { TitleBarItem } from "@earendil-works/pi-roam/v1/web/chrome";
import { usePaneShown } from "@earendil-works/pi-roam/v1/web/layout";
import { usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import { useMainConversation, usePaneConversations } from "@earendil-works/pi-roam/v1/web/sessions";
import { type ComposerButtonProps, useOpenConversation } from "@earendil-works/pi-roam/v1/web/transcript";
import { type CSSProperties, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { endOf, resolved } from "./choice.ts";
import {
	LongestPreference,
	PausePreference,
	SpeakerAt,
	VoiceActivity,
	VoiceMode,
	VoiceService,
	type Voices,
} from "./contract.ts";
import { DictateIcon, MicIcon, MicOffIcon, PlayIcon, WaveIcon } from "./icons.tsx";
import { messages } from "./messages.ts";
import { sendLog } from "./page-fetch.ts";
import { voicePlugin } from "./plugin.ts";
import { useSpeaking } from "./speaking.ts";
import { microphoneError, type VoiceChat, VoiceEngine, type VoicePhase } from "./voice/engine.ts";
import { canMove, moveVoice } from "./voice/move.ts";
import { orbAction } from "./voice/orb.ts";
import { transcriptSender } from "./voice/send.ts";
import { useOutput } from "./voice/use-output.ts";
import styles from "./voice.module.css";
import { SetupSheet, tapOf, useSetupText } from "./voice-setup.tsx";

type Room = {
	readonly bindingId: number;
	readonly key: string;
	readonly session: SessionId;
	readonly conversation: ConversationKey;
	views: number;
	engine?: VoiceEngine;
	ready?: boolean;
	send?: boolean;
};

let nextBindingId = 0;
const rooms = new Map<string, Room>();
function activeRoom() {
	for (const room of rooms.values()) if (room.engine?.running) return room;
}
const live = {
	shownControls: 0,
	listeners: new Set<() => void>(),
	version: 0,
	changed(): void {
		live.version++;
		for (const listener of live.listeners) listener();
	},
	subscribe(listener: () => void): () => void {
		live.listeners.add(listener);
		return () => {
			live.listeners.delete(listener);
		};
	},
};

export function useCallActive() {
	return useSyncExternalStore(live.subscribe, () => !!activeRoom());
}
/** What the line reads of the speech service. */
const STATUS_READ = ["setup"] as const;

export function VoiceStatus({ where }: ComposerButtonProps) {
	useSyncExternalStore(live.subscribe, () => live.version);
	const { session, conversation } = where;
	useLayoutEffect(() => {
		if (session === undefined || conversation === undefined) return;
		const key = `${session}#${conversation}`;
		const room = rooms.get(key) ?? { bindingId: nextBindingId++, key, session, conversation, views: 0 };
		rooms.set(key, room);
		room.views++;
		live.changed();
		return () => {
			room.views--;
			if (!room.views && room.engine?.devicePhase !== "active" && room.engine?.devicePhase !== "reconnecting") {
				rooms.delete(key);
				remembered.delete(key);
			}
			live.changed();
		};
	}, [session, conversation]);
	const service = useHeld(VoiceService, NO_PARAMS, STATUS_READ);
	const setup = service.kind === "ready" ? service.held.data.setup : undefined;
	const setupText = useSetupText()(setup);
	if (where.session === undefined || where.conversation === undefined) return null;
	const key = `${where.session}#${where.conversation}`;
	const active = activeRoom();
	if (active && active.key !== key) return null;
	const engine = rooms.get(key)?.engine;
	const refusal = engine?.running ? undefined : refused.get(key);
	if (engine !== undefined && !engine.running && (refusal !== undefined || (setupText && remembered.has(key)))) {
		const failed = refusal !== undefined || setup?.state === "failed";
		return (
			<span
				className={failed ? styles.failed : styles.going}
				data-voice-line={failed ? "error" : "setup"}
				role={failed ? "alert" : "status"}
			>
				{refusal ?? setupText}
			</span>
		);
	}
	// Only an error, while it lasts (a failure that turned voice mode off stays until the next start); the orb shows
	// the state.
	const error = engine?.error;
	if (engine === undefined || error === undefined || (!engine.running && engine.phase !== "error")) return null;
	return (
		<span aria-live="polite" className={styles.failed} data-voice-line="error" role="alert">
			{error}
		</span>
	);
}

function AwayArrow() {
	return (
		<svg
			aria-hidden="true"
			viewBox="0 0 24 24"
			width="15"
			height="15"
			fill="none"
			stroke="currentColor"
			strokeWidth="2.5"
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			<path d="M5 19 19 5M6 5h13v13" />
		</svg>
	);
}

function useVoiceLink(active: Room, close: () => void, target?: Room) {
	const { t } = useMessages(messages);
	const session = useWorkspace(active.session, ["info"]);
	const conversations = usePaneConversations(active.session);
	const main = useMainConversation(active.session);
	const row =
		conversations.kind === "ready"
			? conversations.conversations.find((c) => c.conversation === active.conversation)
			: undefined;
	const name = session.kind === "ready" ? session.held.data.info.name : undefined;
	const caption = (row?.kind === "subagent" ? [name, row.name].filter(Boolean).join(" · ") : name) || t("anotherChat");
	const links = useLinks();
	const open = useOpenConversation();
	const chat = { kind: "workspace", workspace: active.session } as const;
	const to = {
		kind: "piece",
		piece:
			main.kind === "ready" && main.main !== active.conversation
				? ["~side", "pi.subagents.pane", active.conversation]
				: [],
	} as const;
	const label = t(active.engine?.muted ? "mutedIn" : "activeIn");
	const link = (
		<a
			data-voice-return={target ? "" : undefined}
			aria-label={target ? t("returnTo", caption) : undefined}
			title={caption}
			href={main.kind === "ready" ? links.href(chat, to) : undefined}
			onClick={(event) => {
				if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
				event.preventDefault();
				close();
				if (target?.session === active.session && open) open(active.conversation);
				else if (main.kind === "ready") links.open(chat, to);
			}}
		>
			{target ? (
				<>
					<AwayArrow />
					{t("returnChat")}
				</>
			) : (
				caption
			)}
		</a>
	);
	return { caption, label, link };
}

function VoiceIndicator({ active }: { active: Room }) {
	const popup = usePopup();
	const trigger = useRef<HTMLButtonElement>(null);
	const { caption, label, link } = useVoiceLink(active, () => popup.onOpenChange(false));
	const muted = active.engine?.muted;
	return (
		<TitleBarItem>
			<Popover.Root popup={popup}>
				<Popover.Trigger
					ref={trigger}
					className={styles.statusMic}
					data-passive-status=""
					data-voice-indicator={muted ? "muted" : "active"}
					aria-label={`${label} ${caption}`}
					openOnHover
					delay={0}
					onFocus={(event) => {
						if (!popup.open && event.currentTarget.matches(":focus-visible")) popup.onOpenChange(true);
					}}
				>
					<span>{muted ? <MicOffIcon /> : <MicIcon />}</span>
				</Popover.Trigger>
				<Popover.Portal>
					<Popover.Positioner side="bottom" sideOffset={6}>
						<Popover.Popup
							onKeyDown={(event) => {
								if (event.key === "Escape") trigger.current?.focus();
							}}
							className={styles.statusPopup}
							initialFocus={false}
							data-voice-indicator-popup=""
							data-passive-status=""
						>
							<Popover.Title>
								{label} {link}
							</Popover.Title>
						</Popover.Popup>
					</Popover.Positioner>
				</Popover.Portal>
			</Popover.Root>
		</TitleBarItem>
	);
}

function useShownControl() {
	const shown = usePaneShown();
	useLayoutEffect(() => {
		if (!shown) return;
		live.shownControls++;
		live.changed();
		return () => {
			live.shownControls--;
			live.changed();
		};
	}, [shown]);
}

function MoveVoice({ active, target }: { active: Room; target: Room }) {
	const { t } = useMessages(messages);
	useShownControl();
	const popup = usePopup();
	const { caption, label, link } = useVoiceLink(active, () => popup.onOpenChange(false), target);
	const source = active.engine;
	if (!source?.running) return null;
	const state = source.muted ? "muted" : "active";
	return (
		<Popover.Root popup={popup}>
			<Popover.Trigger
				className={styles.away}
				data-voice-away={state}
				data-passive-status=""
				aria-label={`${label} ${caption}`}
			>
				{source.muted ? <MicOffIcon /> : <MicIcon />}
				<span className={styles.awayOrb} aria-hidden="true">
					<span className={styles.badge}>
						<AwayArrow />
					</span>
				</span>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Positioner side="top" align="end" sideOffset={9}>
					<Popover.Popup className={styles.awayPopup} data-voice-away-popup={state} data-passive-status="">
						<Popover.Close
							className={styles.awayClose}
							aria-label={t("closeVoiceDetails")}
							data-voice-away-close=""
						>
							<CloseIcon />
						</Popover.Close>
						<div className={styles.origin} aria-live="polite">
							<span className={styles.awayOrb} aria-hidden="true" />
							{t(source.muted ? "awayMuted" : "awayActive")}
						</div>
						<Popover.Title className={styles.awayName} title={caption}>
							{caption}
						</Popover.Title>
						<Popover.Description className={styles.awayDetail}>
							{t(source.muted ? "awayKeepMute" : "awayDestination")}
						</Popover.Description>
						<div className={styles.awayActions}>
							{link}
							<button
								type="button"
								disabled={!canMove(source, target)}
								data-voice-move=""
								onClick={(event) => {
									if (
										!event.isTrusted ||
										document.visibilityState !== "visible" ||
										activeRoom() !== active ||
										active.engine !== source ||
										!target.engine ||
										rooms.get(target.key) !== target
									)
										return;
									const next = target.engine;
									moveVoice(source, target, (muted) => {
										remembered.delete(active.key);
										next.speaks = source.speaks;
										startVoice(target.key, next, true, muted);
									});
								}}
							>
								{t("moveHere")}
							</button>
						</div>
					</Popover.Popup>
				</Popover.Positioner>
			</Popover.Portal>
		</Popover.Root>
	);
}

/** A page can show several conversations, and the orb can show only one speaker at a time. */
export function contributeVoiceActivity(host: FacetHost<PiRoamPrincipal>): void {
	const page = voicePlugin.id("page");
	host.serve(VoiceActivity, { compose: (table) => table.find((entry) => entry.type === page)?.value });
	contribute(host, page, (self) => {
		const activity = self.writable<VoiceActivity>({ userSpeaking: false, agentSpeaking: false });
		self.contribute(VoiceActivity, activity);
		const update = () => {
			const engine = activeRoom()?.engine;
			const userSpeaking = engine?.userSpeaking ?? false;
			const agentSpeaking = engine?.phase === "speaking";
			if (userSpeaking !== activity.value.userSpeaking || agentSpeaking !== activity.value.agentSpeaking)
				activity.set({ userSpeaking, agentSpeaking });
		};
		self.open(
			async () => {
				update();
				return live.subscribe(update);
			},
			(stop) => stop(),
		);
	});
}

export function VoiceButton({ where: { session, conversation } }: ComposerButtonProps) {
	useSyncExternalStore(live.subscribe, () => live.version);
	const room = rooms.get(`${session}#${conversation}`);
	const active = activeRoom();
	const shown = usePaneShown();
	if (!room) return null;
	if (active && active !== room)
		return shown ? <MoveVoice key={`${room.key}:${active.key}`} active={active} target={room} /> : null;
	if (!room.engine) return null;
	return <VoiceControl key={room.key} room={room} engine={room.engine} />;
}

/** What the control reads of the speech service: how far it is set up, and its voices (the engine's choice). */
const SERVICE_READ = ["voices", "setup", "ends"] as const;

/** The conversation and the voice mode switch: nothing of their state is shown (the engine follows the view). */
const NO_READ = [] as const;

/** The service's one object. */
const NO_PARAMS = {};

const remembered = new Set<string>();

/** Why voice mode can't start or ended, by conversation: the microphone refused ahead, its models removed. */
const refused = new Map<string, string>();

/** As a page opened anew (tests). */
export function forgetAll(): void {
	remembered.clear();
	refused.clear();
}

function mayStart(key: string, engine: VoiceEngine, trusted: boolean) {
	const room = rooms.get(key);
	return (
		trusted &&
		document.visibilityState === "visible" &&
		room?.engine === engine &&
		room.views > 0 &&
		room.send &&
		engine.outputReady &&
		!activeRoom()
	);
}

function startVoice(key: string, engine: VoiceEngine, trusted: boolean, muted = false) {
	if (!mayStart(key, engine, trusted)) return;
	remembered.delete(key);
	refused.delete(key);

	void engine.start({ duplex: true, trusted, muted });
}

/** The setup's sheet. */
const SETUP = "voice-setup";

/**
 * Has voice mode start in conversation `key` once it is ready. The browser asks for the microphone now, in the tap,
 * rather than minutes later out of nowhere; a refusal is said at once and takes the wait back.
 */
async function waitFor(key: string, engine: VoiceEngine): Promise<void> {
	remembered.add(key);
	refused.delete(key);
	live.changed();
	try {
		await engine.probeInput();
	} catch (error) {
		engine.cancelPreparation();
		remembered.delete(key);
		refused.set(key, microphoneError(error));
		live.changed();
	}
}

function VoiceBinding({ room }: { room: Room }) {
	const { session, conversation, key } = room;
	const { t } = useMessages(messages);
	const params = useMemo(() => ({ session, conversation }), [session, conversation]);
	const service = useHeld(VoiceService, NO_PARAMS, SERVICE_READ);
	const feedHold = useHeld(AgentConversation, params, NO_READ);
	const modeHold = useHeld(VoiceMode, params, NO_READ);
	const serviceHeld = service.kind === "ready" ? service.held : undefined;
	const feed = feedHold.kind === "ready" ? feedHold.held : undefined;
	const mode = modeHold.kind === "ready" ? modeHold.held.can.send : undefined;
	const setup = serviceHeld?.data.setup;
	const ready = setup?.state === "ready";

	const { speaking } = useSpeaking();
	const [longest] = usePreference(LongestPreference);
	const ends = serviceHeld?.data.ends ?? "pause";
	const place = useMemo(() => ({ workspace: session }), [session]);
	const speaker = useHeld(SpeakerAt, place, ["speaker"]);
	const choice = speaker.kind === "ready" ? speaker.held.data.speaker : null;
	const [pause] = usePreference(PausePreference);
	const voices = serviceHeld?.data.voices ?? null;
	const engine = useVoiceEngine({ session, conversation, feed, serviceHeld, voices, choice, speaking, mode, ready });
	const send = feed?.can.send !== undefined && mode !== undefined;
	useLayoutEffect(() => {
		if (room.engine !== engine) return;
		room.ready = ready;
		room.send = send;
		live.changed();
	}, [room, ready, send, engine]);
	// The person's pause reaches the room (again after each welcome: the engine keeps it).
	useEffect(() => engine.setEnds(endOf(ends, pause, longest)), [engine, ends, pause, longest]);

	// Its models were removed while it listened: it ends here with a sentence, and starts nowhere by itself.
	const removed = engine.running && setup?.state === "unasked";
	const removedText = t("removedWhileOn");
	useEffect(() => {
		if (!removed) return;
		remembered.clear();
		refused.set(key, removedText);
		engine.stop("removed");
		live.changed();
	}, [removed, removedText, engine, key]);

	return null;
}

function VoiceControl({ room, engine }: { room: Room; engine: VoiceEngine }) {
	const { t } = useMessages(messages);
	const service = useHeld(VoiceService, NO_PARAMS, STATUS_READ);
	const setup = service.kind === "ready" ? service.held.data.setup : undefined;
	const setupText = useSetupText()(setup);
	const sheet = useSheet();
	useShownControl();
	const { key, ready } = room;
	// The orb follows the sound frame by frame, outside React.
	const orb = useRef<HTMLSpanElement>(null);
	const on = engine.running;
	useEffect(() => {
		if (!on) return;
		let frame = requestAnimationFrame(function draw() {
			const loud = engine.phase === "hearing" || engine.phase === "speaking" || engine.phase === "listening";
			orb.current?.style.setProperty("--level", (loud ? engine.level : 0).toFixed(3));
			frame = requestAnimationFrame(draw);
		});
		return () => cancelAnimationFrame(frame);
	}, [on, engine]);

	const blocked = engine.audioBlocked;
	useEffect(() => {
		if (!blocked) return;
		const touched = (event: Event) => {
			if (
				event.target instanceof Element &&
				event.target.closest('[data-passive-status], [data-voice-stop], [data-voice-button="on"]')
			)
				return;
			if (event.isTrusted && document.visibilityState === "visible" && engine.outputReady) engine.unblock();
		};
		addEventListener("pointerdown", touched, { capture: true });
		return () => removeEventListener("pointerdown", touched, { capture: true });
	}, [blocked, engine]);

	// It became ready with the sheet open: voice mode starts, the sheet has nothing more to say.
	const open = sheet.isOpen(SETUP);
	useEffect(() => {
		if (ready && open) sheet.close();
	}, [ready, open, sheet]);

	const waiting = remembered.has(key) && !on;
	const tap = on ? "toggle" : tapOf(setup?.state, waiting);
	if (!on && (service.kind !== "ready" || tap === "none" || !room.send)) return null;
	const wait = (trusted: boolean) => {
		if (!mayStart(key, engine, trusted)) return;
		if (!remembered.has(key)) void waitFor(key, engine);
	};
	const forget = () => {
		engine.cancelPreparation();
		remembered.delete(key);
		live.changed();
	};
	const press = (event: { isTrusted: boolean }, speaks = true) => {
		if (!event.isTrusted || document.visibilityState !== "visible" || engine.running !== on) return;
		if (!on && !waiting) engine.speaks = speaks;
		if (tap === "toggle") return toggle(event.isTrusted);
		if (!engine.outputReady) return;
		if (tap === "wait-quietly" && !remembered.has(key)) engine.prepareOutput(event.isTrusted);
		if (tap === "forget") return forget();
		refused.delete(key);
		if (tap !== "ask") wait(event.isTrusted);
		if (tap !== "wait-quietly") sheet.open(SETUP);
	};
	const stop = () => {
		remembered.delete(key);
		engine.stop("button");
	};
	const toggle = (trusted: boolean) => {
		switch (orbAction(engine, on)) {
			case "unblock":
				return engine.unblock();
			case "interrupt":
				return engine.interrupt();
			case "stop":
				return stop();
			case "start":
				return startVoice(key, engine, trusted);
		}
	};
	const action = orbAction(engine, on);
	const phase = engine.phase;
	const state = engine.waiting > 0 ? t("waiting", engine.waiting) : t(phaseKey(phase));
	const error = engine.error;
	const title = error === undefined ? state : `${state}: ${error}`;
	const off = setupText ?? t("voiceOn");
	const label = !on
		? error === undefined
			? off
			: `${t("error")}: ${error}. ${t("voiceOn")}`
		: action === "unblock"
			? t("unblock")
			: action === "interrupt"
				? `${title}. ${t("stopSpeaking")}`
				: `${title}. ${t(engine.speaks ? "voiceOff" : "dictateOff")}`;
	return (
		<span className={styles.control} data-voice={on ? phase : ready ? "off" : setup?.state}>
			{action === "unblock" ? (
				<IconButton
					aria-label={t(engine.speaks ? "voiceOff" : "dictateOff")}
					data-voice-stop=""
					density="default"
					hierarchy="tertiary"
					onClick={(event) => {
						if (event.isTrusted && engine.running) stop();
					}}
				>
					<PlayIcon playing />
				</IconButton>
			) : null}
			{on ? (
				<IconButton
					aria-label={engine.inputRequested ? t("mute") : t("unmute")}
					aria-pressed={engine.muted}
					className={styles.mute}
					data-voice-mute={engine.muted ? "on" : "off"}
					density="default"
					hierarchy="tertiary"
					onClick={(event) => {
						if (event.isTrusted) engine.setMuted(engine.inputRequested);
					}}
				>
					{engine.muted ? <MicOffIcon /> : <MicIcon />}
				</IconButton>
			) : null}
			<Tooltip.Root key={action === "unblock" ? "retry" : "orb"}>
				<Tooltip.Trigger
					render={
						<IconButton
							aria-label={label}
							aria-pressed={on}
							className={styles.button}
							data-voice-button={on ? "on" : "off"}
							density="default"
							hierarchy="tertiary"
							onClick={(event) => press(event)}
						/>
					}
				>
					{on ? <span className={styles.orb} data-phase={phase} ref={orb} /> : <WaveIcon />}
					{on || (setup?.state !== "downloading" && setup?.state !== "starting") ? null : (
						<span
							aria-hidden
							className={styles.ring}
							data-state={setup.state}
							style={{ "--percent": setup.percent } as CSSProperties}
						/>
					)}
					{error === undefined && phase !== "error" && (on || setup?.state !== "failed") ? null : (
						<span aria-hidden className={styles.dot} />
					)}
				</Tooltip.Trigger>
				<Tooltip.Portal>
					<Tooltip.Positioner side="top">
						<Tooltip.Popup>{on ? title : error === undefined ? off : title}</Tooltip.Popup>
					</Tooltip.Positioner>
				</Tooltip.Portal>
			</Tooltip.Root>
			{!on && !waiting ? (
				<IconButton
					aria-label={t("dictateOn")}
					data-voice-kind="dictate"
					className={styles.button}
					density="default"
					hierarchy="tertiary"
					onClick={(event) => press(event, false)}
				>
					<DictateIcon />
				</IconButton>
			) : null}
			{open ? (
				<SetupSheet
					onClose={sheet.close}
					onForget={forget}
					onWait={wait}
					refused={refused.get(key)}
					waiting={waiting}
				/>
			) : null}
		</span>
	);
}

/** A phase's words: its message's key (each phase has one of its name). */
function phaseKey(phase: VoicePhase): VoicePhase {
	return phase;
}

type EngineInputs = {
	readonly session: SessionId;
	readonly conversation: ConversationKey;
	readonly feed: Held<typeof AgentConversation> | undefined;
	readonly serviceHeld: Held<typeof VoiceService, typeof SERVICE_READ> | undefined;
	readonly voices: Voices | null;
	readonly speaking: Parameters<typeof resolved>[2];
	readonly choice: Parameters<typeof resolved>[1];
	readonly mode: Held<typeof VoiceMode>["can"]["send"];
	/** The speech server can be used. */
	readonly ready: boolean;
};

type Calls = Pick<EngineInputs, "feed" | "serviceHeld" | "voices" | "choice" | "speaking" | "mode"> & {
	run: Action["overlap"];
	ask: Action["overlap"];
};
function createSession(
	host: ReturnType<typeof useHost>,
	session: SessionId,
	conversation: ConversationKey,
	initial: Calls,
) {
	const now = { current: initial };
	const engine = new VoiceEngine(
		{
			address: async (onForbidden) => {
				const service = now.current.serviceHeld;
				if (service === undefined) throw new Error("the speech service isn't reachable yet");
				const answer = await callValue(now.current.ask, (ctx) =>
					service.plain.roomUrl({ session, conversation }, ctx).catch((error: unknown) => {
						if (isChordError(error, "forbidden")) onForbidden();
						throw error;
					}),
				);
				return answer.url;
			},
		},
		() => chatOf(host, now.current.feed, now.current.run),
		() => resolved(now.current.voices, now.current.choice, now.current.speaking),
		live.changed,
		() => true,
		sendLog,
	);
	return { engine, now };
}
type Session = ReturnType<typeof createSession>;
const remounting = new WeakSet<object>();
export function VoiceLifetime() {
	useSyncExternalStore(live.subscribe, () => live.version);
	useLayoutEffect(() => {
		for (const room of rooms.values()) {
			if (!room.views && !room.engine?.running) {
				rooms.delete(room.key);
				live.changed();
			}
		}
	});
	const host = useHost();
	useLayoutEffect(
		() => () => {
			remembered.clear();
			remounting.add(host);
			queueMicrotask(() => remounting.delete(host));
		},
		[host],
	);
	const active = activeRoom();
	return (
		<>
			{[...rooms.values()].map((room) => (
				<VoiceBinding key={room.bindingId} room={room} />
			))}
			{active &&
				live.shownControls === 0 &&
				(active.engine?.devicePhase === "active" || active.engine?.devicePhase === "reconnecting") && (
					<VoiceIndicator key={active.key} active={active} />
				)}
		</>
	);
}
const detached = new Map<string, { binding: Session; host: object; person: string }>();

/**
 * The conversation's engine, redrawing its caller at each of its changes: its room the person's (VoiceService's
 * `roomUrl`), its chat the conversation as the person (Read, Send, Stop), its voice the person's preference against the
 * service's voices, and its switch the worker's `VoiceMode` (set while it runs, again whenever that object is new).
 */
function useVoiceEngine({
	session,
	conversation,
	feed,
	serviceHeld,
	voices,
	choice,
	speaking,
	mode,
	ready,
}: EngineInputs): VoiceEngine {
	// The conversation's calls (sends, stops, the view's watch) may be out together, a send while one is out included
	// (`overlap`, as the composer's); the room's address is the service's.
	const { overlap: run } = useAction(feed);
	const { overlap: ask } = useAction(serviceHeld);
	const { overlap: switchRun } = useAction(mode);
	const host = useHost();
	const me = useMe();
	const person = me?.kind === "person" ? me.person : undefined;
	const [binding, setBinding] = useState(() =>
		createSession(host, session, conversation, { feed, serviceHeld, voices, choice, speaking, run, ask, mode }),
	);
	const { engine, now } = binding;
	useLayoutEffect(() => engine.diagnostics.attach({ session, conversation }), [engine, session, conversation]);
	const output = useOutput(engine.running);
	const key = `${session}#${conversation}`;
	const authorized = feed?.can.send !== undefined && mode !== undefined;
	const usable = authorized ? output : null;
	const scope = useRef({ person, ready, usable });
	useLayoutEffect(() => {
		now.current = { feed, serviceHeld, voices, choice, speaking, run, ask, mode };
		if (person !== scope.current.person || !authorized) {
			remembered.delete(key);
			if (engine.running) engine.stop("authority");
		}
		scope.current = { person, ready, usable };
	});
	useLayoutEffect(() => {
		const previous = detached.get(key);
		const prior = previous?.binding.now.current;
		const current = scope.current;
		if (
			previous &&
			previous.host === host &&
			remounting.has(host) &&
			previous.person === current.person &&
			current.ready &&
			previous.binding.engine.canReattach(current.usable) &&
			prior?.feed?.can.send === now.current.feed?.can.send &&
			prior?.serviceHeld?.plain === now.current.serviceHeld?.plain &&
			prior?.mode === now.current.mode
		) {
			detached.delete(key);
			setBinding(previous.binding);
			return;
		}

		const room = rooms.get(key);
		if (!room) return;
		room.engine = engine;
		return () => {
			const leave = () => {
				if (room.engine === engine) room.engine = undefined;
				engine.stop("unmount");
				live.changed();
			};
			const { person, ready, usable } = scope.current;

			remembered.delete(key);
			if (person && ready && engine.canReattach(usable)) {
				const entry = { binding, person, host };
				detached.set(key, entry);
				queueMicrotask(() => {
					if (detached.get(key) === entry) {
						detached.delete(key);
						leave();
					}
				});
			} else leave();
		};
	}, [key, binding, engine, now, host]);
	useLayoutEffect(() => {
		engine.forget = () => remembered.delete(key);
		return () => {
			engine.forget = undefined;
		};
	}, [engine, key]);
	useLayoutEffect(() => {
		if (usable === null) remembered.delete(key);
		engine.setOutputParticipant(usable);
		live.changed();
	}, [engine, usable, key]);
	useLayoutEffect(() => usable?.continuity?.subscribe(live.changed), [usable]);
	const devices = usable?.devices;
	useLayoutEffect(() => {
		if (!devices || !ready) return;
		const owner = new AbortController();
		const scope = { session, conversation };
		const idle = () => !owner.signal.aborted && engine.devicePhase === "stopped" && !activeRoom();
		const accept = (event: Event) =>
			idle() &&
			event instanceof Event &&
			event.isTrusted &&
			event.type === "click" &&
			event.eventPhase !== Event.NONE &&
			document.visibilityState === "visible";
		devices.attachVoice(
			{
				scope,
				phase: () => engine.devicePhase,
				canStart: idle,
				canSelect: idle,
				start(event) {
					if (!accept(event)) return false;
					engine.speaks = true;
					startVoice(key, engine, true);
					return engine.running;
				},
				select(id, event) {
					if (!accept(event)) return false;
					engine.selectedInput = id;
					return true;
				},
			},
			owner.signal,
		);
		engine.deviceObserver = {
			refresh: () => void devices.refresh(),
			changed: () => devices.changed(scope),
			captured: (id) => devices.captured(scope, id),
		};
		if (engine.running) devices.captured(scope, engine.capturedInput);
		return () => {
			owner.abort();
			engine.deviceObserver = undefined;
			if (engine.selectedInput) remembered.delete(key);
			engine.selectedInput = "";
		};
	}, [devices, ready, session, conversation, key, engine]);
	// Defer a pending setup start past StrictMode replay.
	useEffect(() => {
		if (!ready || usable === null) return;
		const start = () => {
			if (document.hidden || !remembered.has(key) || engine.running || engine.phase === "error") return;

			if (mayStart(key, engine, true)) {
				remembered.delete(key);
				void engine.start();
			}
		};
		const starting = setTimeout(start);
		document.addEventListener("visibilitychange", start);
		return () => {
			clearTimeout(starting);
			document.removeEventListener("visibilitychange", start);
		};
	}, [engine, key, ready, usable]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the engine reads the new feed through `now`.
	useEffect(() => engine.rebind(), [engine, feed]);
	// The person's voice reaches the room.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the engine reads the voice through `now`.
	useEffect(() => engine.voiceChanged(), [engine, voices, choice, speaking]);
	// The worker's switch follows the engine: on while it runs (set again for a new object: a worker that started
	// again forgot it), off when it stops; its language, the voice's.
	const running = engine.running && engine.speaks;
	const language = running ? resolved(voices, choice, speaking).language : undefined;
	useEffect(() => {
		if (mode === undefined) return;
		if (!running && !wasOn.has(mode)) return;
		if (running) wasOn.add(mode);
		else wasOn.delete(mode);
		void switchRun((ctx) => mode.set({ on: running, ...(language === undefined ? {} : { language }) }, ctx)).then(
			(done) => {
				if (done.kind === "failed") reportError("badlogic.voice: voice mode's switch", done.error);
			},
		);
	}, [mode, running, language, switchRun]);
	return engine;
}

/** The switches this page set on (by their object), so turning off is said only to one that was told on. */
const wasOn = new WeakSet<object>();

/**
 * The conversation as voice mode uses it: its view (Read), sending as the person (Send), stopping the agent (Stop),
 * each call through `run`.
 */
function chatOf(
	host: ReturnType<typeof useHost>,
	feed: Held<typeof AgentConversation> | undefined,
	run: Action["overlap"],
): VoiceChat | undefined {
	const view = feed?.can.read?.view;
	const send = feed?.can.send?.submit;
	const stop = feed?.can.stop?.abort;
	if (view === undefined || send === undefined) return undefined;
	return {
		// The feed's `view` is Durable's conversation view, sent as `unknown()` (no schema).
		view: view as VoiceChat["view"],
		chatMode: false,
		agentName: "Pi",
		run,
		// What the person says while the agent works reaches it at its next step, as a press of Send does (a message
		// that interrupts stops the run first: `voice/transcripts.ts`).
		...transcriptSender(host, (args) => callValue(run, (ctx) => send(args, ctx))),
		stop: async () => {
			if (stop !== undefined) await callValue(run, (ctx) => stop(ctx));
			return { restored: [] };
		},
	};
}

/** `call`'s value through `run`; its refusal rejects with its words (the engine reports it, or tries again). */
async function callValue<T>(run: Action["overlap"], call: (ctx: Context) => Promise<T>): Promise<T> {
	const result = await run(call);
	if (result.kind === "failed") throw new Error(result.error);
	return result.value;
}
