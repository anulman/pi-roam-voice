const owners = new WeakMap<Session, () => void>();
type Session = Partial<EventTarget> & { type: string; readonly state?: string };

function audioSession(): Session | undefined {
	return (navigator as Navigator & { audioSession?: Session }).audioSession;
}

export function currentPolicy() {
	const session = audioSession(),
		owner = session && owners.get(session),
		type = session?.type;
	return () => session === audioSession() && (!session || (owners.get(session) === owner && session.type === type));
}

export function requestDuplex(target?: Session): (() => void) | undefined {
	let claimed: Session | undefined;
	const restore = () => {
		const session = claimed;
		if (!session) return;
		claimed = undefined;
		if (owners.get(session) !== restore) return;
		try {
			if (session.type === "play-and-record") session.type = "auto";
		} catch {}
	};
	try {
		const session = target ?? audioSession();
		if (session?.type !== "auto" || session.state === "interrupted") return undefined;
		claimed = session;
		owners.set(session, restore);
		session.type = "play-and-record";
		if (session.type === "play-and-record") return restore;
		restore();
	} catch {
		restore();
	}
	return undefined;
}

const trackLeadMs = 1000;
const headsetWindowMs = 12000;
export class HeadsetDuplex {
	#pending?: {
		session: Session;
		release: () => void;
		track: MediaStreamTrack;
		start: number;
		explicit: boolean;
		playback: boolean;
		lifetime: AbortController;
	};
	cancel = () => {
		const pending = this.#pending;
		this.#pending = undefined;
		if (!pending) return;
		pending.lifetime.abort();
		try {
			const { session, release, playback } = pending;
			if (playback && audioSession() === session && owners.get(session) === release && session.type === "playback")
				session.type = "auto";
		} catch {}
	};
	mute(
		track: MediaStreamTrack | undefined,
		release: (() => void) | undefined,
		lease: AbortSignal | undefined,
		explicit: boolean,
	) {
		const prior = this.#pending;
		if (prior) {
			const age = Date.now() - prior.start;
			if (explicit && !prior.explicit && prior.track === track && age >= 0 && age < trackLeadMs)
				prior.explicit = true;
			else this.cancel();
			if (!release || this.#pending) return;
		}
		if (!release || !track || track.readyState !== "live" || !track.enabled || lease?.aborted) return;
		try {
			const session = audioSession();
			if (
				!session ||
				owners.get(session) !== release ||
				session.type !== "play-and-record" ||
				session.state !== "active" ||
				!session.addEventListener
			)
				return;
			const lifetime = new AbortController();
			const options = { signal: lifetime.signal };
			this.#pending = {
				session,
				release,
				track,
				start: Date.now(),
				explicit,
				playback: false,
				lifetime,
			};
			const timer = setTimeout(() => {
				if (!this.#pending?.playback) this.cancel();
			}, headsetWindowMs);
			lifetime.signal.addEventListener("abort", () => clearTimeout(timer));
			lease?.addEventListener("abort", this.cancel, options);
			session.addEventListener(
				"statechange",
				() => {
					if (session.state !== "active" || session.type !== (this.#pending?.playback ? "playback" : "auto"))
						this.cancel();
				},
				options,
			);
		} catch {
			this.cancel();
		}
	}
	playback() {
		const pending = this.#pending;
		if (!pending?.explicit || pending.playback) return;
		const { session, release, track } = pending;
		try {
			if (
				audioSession() !== session ||
				owners.get(session) !== release ||
				session.state !== "active" ||
				(session.type !== "play-and-record" && session.type !== "auto") ||
				!track.enabled ||
				track.readyState !== "live" ||
				navigator.mediaSession?.playbackState === "paused"
			)
				return;
			pending.playback = true;
			session.type = "playback";
			pending.playback = session.type === "playback";
		} catch {
			this.cancel();
		}
	}
	get playbackSignal() {
		return this.playing ? this.#pending?.lifetime.signal : undefined;
	}
	get playing() {
		const pending = this.#pending;
		if (!pending?.playback) return false;
		try {
			const { session, release, track } = pending;
			return (
				track.readyState === "live" &&
				track.enabled &&
				audioSession() === session &&
				owners.get(session) === release &&
				session.state === "active" &&
				session.type === "playback"
			);
		} catch {
			return false;
		}
	}
	take(track: MediaStreamTrack | undefined) {
		const pending = this.#pending;
		const playback = this.playing;
		this.cancel();
		if (!pending?.explicit || track !== pending.track || track.readyState !== "live" || !track.enabled || track.muted)
			return;
		const age = Date.now() - pending.start;
		if (age < 0 || (pending.playback ? !playback : age >= headsetWindowMs)) return;
		try {
			const session = audioSession();
			if (
				session === pending.session &&
				owners.get(session) === pending.release &&
				session.type === "auto" &&
				(!pending.playback || navigator.mediaSession?.playbackState !== "paused") &&
				session.state === "active"
			)
				return requestDuplex(session);
		} catch {}
	}
}

export function keepDuplex(
	release: () => void,
	track: MediaStreamTrack,
	end: () => void,
	lease: AbortSignal | undefined,
	headset: boolean,
) {
	const lifetime = new AbortController();
	try {
		const session = audioSession();
		if (
			lease?.aborted ||
			!session?.addEventListener ||
			owners.get(session) !== release ||
			session.type !== "play-and-record" ||
			track.muted
		)
			return;
		const same = currentPolicy();
		const valid = () => {
			try {
				return (
					same() &&
					!lease?.aborted &&
					track.readyState === "live" &&
					track.enabled &&
					(headset ? !("state" in session) : !!lease && session.state === "active" && !track.muted)
				);
			} catch {
				return false;
			}
		};
		if (!valid()) return;
		const { signal } = lifetime;
		lease?.addEventListener("abort", end, { signal });
		session.addEventListener(
			"statechange",
			() => {
				if (!valid()) end();
			},
			{ signal },
		);
		const held = { lifetime, valid, headset, expectMute: headset };
		track.addEventListener(
			"unmute",
			() => {
				held.expectMute = false;
				if (!valid()) end();
			},
			{ signal },
		);
		return held;
	} catch {
		lifetime.abort();
	}
}
