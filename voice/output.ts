import type { ProviderDevices } from "./devices.ts";
import { requestDuplex } from "./duplex.ts";

export type OutputParticipant = { devices?: ProviderDevices; begin(): OutputLease | undefined };
export type OutputLease = {
	attach(context: AudioContext, mutedPlayback?: () => AbortSignal | undefined): void;
	attached?(): AbortSignal | undefined;
	beforeResume(explicit: boolean): boolean;
	cancel(): void;
};

export class OutputParticipation {
	#participant: OutputParticipant | undefined;
	#lease: OutputLease | undefined;
	#waiting: { restore: (() => void) | undefined; timer: ReturnType<typeof setTimeout> } | undefined;
	attached() {
		try {
			return this.#lease?.attached?.();
		} catch {
			return undefined;
		}
	}
	set(participant: OutputParticipant | undefined) {
		if (participant === this.#participant) return;
		this.cancel();
		this.#participant = participant;
	}
	begin(trusted: boolean, waiting = false) {
		this.cancel();
		if (!trusted || !this.#participant || document.hidden || document.visibilityState !== "visible") return;

		try {
			this.#lease = this.#participant.begin();
		} catch {}
		if (!this.#lease) return;
		if (waiting) {
			this.#waiting = { restore: requestDuplex(), timer: setTimeout(this.cancel, 10000) };
			document.addEventListener("visibilitychange", this.cancel);
		}
		window.addEventListener("pagehide", this.cancel);
	}
	takeDuplex() {
		const waiting = this.#waiting;
		if (!waiting) return;
		clearTimeout(waiting.timer);
		this.#waiting = undefined;
		document.removeEventListener("visibilitychange", this.cancel);
		return waiting.restore;
	}
	attach(context: AudioContext, mutedPlayback?: () => AbortSignal | undefined) {
		if (document.hidden) return this.cancel();
		try {
			const lease = this.#lease;
			lease?.attach(context, () => (this.#lease === lease ? mutedPlayback?.() : undefined));
		} catch {
			this.cancel();
		}
	}
	beforeResume(explicit: boolean) {
		try {
			return this.#lease?.beforeResume(explicit) ?? true;
		} catch {
			this.cancel();
			return false;
		}
	}
	cancel = () => {
		const lease = this.#lease;
		if (!lease) return;
		this.#lease = undefined;
		window.removeEventListener("pagehide", this.cancel);
		this.takeDuplex()?.();
		try {
			lease.cancel();
		} catch {}
	};
}
