import { currentPolicy } from "./duplex.ts";
import type { DiagnosticSink } from "./duplex-contract.ts";

const action = "togglemicrophone" as MediaSessionAction;
type Observer = (muted: boolean) => void;
let observers = new Set<Observer>();
let registered: MediaSession | undefined;
let generation = 0;

export function observeMicrophone(change: Observer): (() => void) | undefined {
	const listeners = observers;
	try {
		const session = navigator.mediaSession;
		if (!listeners.size) {
			if (typeof session?.setMicrophoneActive !== "function") return;
			session.setActionHandler(action, (event) => {
				if (listeners !== observers) return;
				if (
					!event ||
					typeof event !== "object" ||
					!("isActivating" in event) ||
					typeof event.isActivating !== "boolean"
				) {
					generation++;
					return;
				}
				for (const listener of listeners) listener(!event.isActivating);
			});
		}
		registered = session;
		generation++;
		listeners.add(change);
		return () => {
			if (!listeners.delete(change)) return;
			generation++;
			if (listeners.size) return;
			observers = new Set();
			registered = undefined;
			try {
				session.setActionHandler(action, null);
			} catch {}
		};
	} catch {}
}

function audioSession() {
	return (navigator as Navigator & { audioSession?: EventTarget & { state?: string; type?: string } }).audioSession;
}
export function available(track: MediaStreamTrack | undefined) {
	try {
		return track?.readyState === "live" && track.enabled && !track.muted && audioSession()?.state !== "interrupted";
	} catch {
		return false;
	}
}

export class HeadsetActivation {
	#pending?: AbortController;
	#join?: () => void;
	get pending() {
		return !!this.#pending;
	}
	rejoin() {
		this.#join?.();
	}
	cancel = () => {
		this.#join = undefined;
		this.#pending?.abort();
		this.#pending = undefined;
	};
	pair(
		track: MediaStreamTrack,
		lease: AbortSignal | undefined,
		commit: (valid: () => boolean) => void,
		trace?: DiagnosticSink,
	) {
		this.cancel();
		if (lease?.aborted || observers.size !== 1 || !track.enabled || track.readyState !== "live") return;
		try {
			const session = audioSession(),
				epoch = generation;
			const pending = new AbortController();
			this.#pending = pending;
			const options = { signal: pending.signal };
			lease?.addEventListener("abort", this.cancel, options);
			track.addEventListener("mute", this.cancel, options);
			track.addEventListener("ended", this.cancel, options);
			let policy = currentPolicy();
			const valid = () =>
				this.#pending === pending &&
				epoch === generation &&
				navigator.mediaSession === registered &&
				policy() &&
				(!session || !("state" in session) || session.state === "active");
			session?.addEventListener?.(
				"statechange",
				() => {
					if (!valid()) this.cancel();
				},
				options,
			);
			const ready = () => {
				if (this.#pending !== pending) return;
				if (!valid() || !available(track)) return this.cancel();
				trace?.(this.#join ? "voice.activate.rejoin" : "voice.track-ready");
				this.#join = ready;
				commit(valid);
				if (lease) policy = currentPolicy();
			};
			if (!valid()) return this.cancel();
			if (!track.muted) return ready();
			trace?.("voice.activate.wait-track");
			track.addEventListener("unmute", ready, { ...options, once: true });
		} catch {
			this.cancel();
		}
	}
}
