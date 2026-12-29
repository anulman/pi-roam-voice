const transitionMs = 1000;
const holdMs = 12000;
type Session = EventTarget & { type: string; state: string };
function activeDuplex() {
	try {
		const session = (navigator as Navigator & { audioSession?: Session }).audioSession;
		if (session?.type === "play-and-record" && session.state === "active") return session;
	} catch {}
	return undefined;
}

export class DuplexTransition {
	#hiddenAt?: number;
	#pending?: AbortController;
	readonly #release: () => void;
	constructor(release: () => void) {
		this.#release = release;
	}
	hidden(hidden: boolean) {
		if (hidden) {
			this.#hiddenAt ??= Date.now();
			return;
		}
		this.#hiddenAt = undefined;
		if (this.#pending) this.#release();
	}
	clear() {
		this.#pending?.abort();
		this.#pending = undefined;
	}
	muted(track: MediaStreamTrack | undefined, lease: AbortSignal | undefined) {
		const start = this.#hiddenAt;
		if (
			!lease ||
			lease.aborted ||
			start === undefined ||
			!document.hidden ||
			document.visibilityState !== "hidden" ||
			!track?.muted ||
			!track.enabled ||
			track.readyState !== "live"
		)
			return this.#release();
		const elapsed = Date.now() - start;
		const session = activeDuplex();
		if (!session || elapsed < 0 || elapsed > transitionMs || this.#pending) return this.#release();
		const pending = new AbortController();
		this.#pending = pending;
		const options = { signal: pending.signal };
		const valid = () => activeDuplex() === session && Date.now() >= start && Date.now() - start < holdMs;
		try {
			const timer = setTimeout(this.#release, holdMs - elapsed);
			pending.signal.addEventListener("abort", () => clearTimeout(timer));
			lease.addEventListener("abort", this.#release, options);
			session.addEventListener(
				"statechange",
				() => {
					if (!valid()) this.#release();
				},
				options,
			);
			track.addEventListener(
				"unmute",
				() => {
					if (!valid() || track.muted || !track.enabled || track.readyState !== "live") this.#release();
					else this.clear();
				},
				options,
			);
		} catch {
			this.#release();
		}
	}
}
