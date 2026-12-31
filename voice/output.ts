import type { DuplexClient as AudioClient, DuplexDriver as AudioDriver, DiagnosticSink } from "./audio-contract.ts";
import type { ProviderDevices } from "./devices.ts";
import type { DuplexDriver } from "./duplex-contract.ts";
import type { VoiceMedia } from "./media.ts";
import type { Monitor } from "./room-proof.ts";

export type OutputParticipant = {
	readonly continuity?: { readonly state: "live" | "held" | "closed"; subscribe(listener: () => void): () => void };
	hold?(signal: AbortSignal): boolean;
	monitor?(signal: AbortSignal, proof: Monitor): void;
	devices?: ProviderDevices;
	record?(
		event: Event,
		owner: AbortSignal,
		handle: string,
		lost: () => void,
		frame?: (samples: Float32Array, rate: number) => void,
	): Promise<import("../capture.ts").Capture>;
	openDuplex(signal: AbortSignal): AudioDriver;
	preview(owner: AbortSignal, source: Promise<ArrayBuffer>): Promise<void>;
};

export function sharedPreview(participant: OutputParticipant): Pick<VoiceMedia, "preview"> {
	return { preview: (signal, load) => participant.preview(signal, load()) };
}

type Callbacks = Pick<AudioClient, "trace" | "transport"> & {
	revoked(): void;
	captured(id?: string): void;
	inputReady(trace: DiagnosticSink): void;
	stalled(): void;
};

type Lease = { owner: AbortController; driver: AudioDriver };

export class ManagedMedia implements VoiceMedia {
	readonly participant: OutputParticipant;
	readonly #callbacks: Callbacks;
	readonly preview: VoiceMedia["preview"];
	#pending?: Lease;
	#timer?: ReturnType<typeof setTimeout>;
	#active?: AudioDriver;

	constructor(participant: OutputParticipant, callbacks: Callbacks) {
		this.participant = participant;
		this.#callbacks = callbacks;
		this.preview = sharedPreview(participant).preview;
	}
	get active() {
		return this.#active;
	}
	#open(): Lease {
		if (this.#pending) return this.#pending;
		const owner = new AbortController();
		try {
			const driver = this.participant.openDuplex(owner.signal);
			driver.signal.throwIfAborted();
			return { owner, driver };
		} catch (error) {
			owner.abort();
			throw error;
		}
	}
	async probe(inputId: string) {
		const lease = this.#open();
		this.#pending = lease;
		try {
			await lease.driver.probe(inputId);
		} finally {
			if (this.#pending === lease && !this.#timer) this.cancel();
		}
	}
	prepare(trusted: boolean) {
		this.cancel();
		if (!trusted || document.visibilityState !== "visible") return;
		try {
			this.#pending = this.#open();
			this.#pending.driver.prepare(true);
			this.#timer = setTimeout(this.cancel, 10000);
			document.addEventListener("visibilitychange", this.cancel);
			window.addEventListener("pagehide", this.cancel);
		} catch {
			this.cancel();
		}
	}
	#take() {
		const lease = this.#pending;
		this.#pending = undefined;
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
			document.removeEventListener("visibilitychange", this.cancel);
			window.removeEventListener("pagehide", this.cancel);
		}
		return lease;
	}
	cancel = () => {
		this.#take()?.owner.abort();
	};
	openDuplex(signal: AbortSignal): DuplexDriver {
		signal.throwIfAborted();
		const { driver, owner } = this.#take() ?? this.#open();
		const callbacks = this.#callbacks;
		this.#active = driver;
		signal.addEventListener(
			"abort",
			() => {
				this.#active = undefined;
				owner.abort();
			},
			{ once: true },
		);
		driver.signal.throwIfAborted();
		driver.signal.addEventListener("abort", callbacks.revoked, { once: true, signal });
		return {
			get muted() {
				return driver.muted;
			},
			get speaking() {
				return driver.speaking;
			},
			get inputRequested() {
				return driver.inputRequested;
			},
			get echoCancellation() {
				return driver.echoCancellation;
			},
			policyGuard: () => driver.policyGuard(),
			dispatch(command) {
				if (!driver.signal.aborted && command.type !== "check" && command.type !== "visibility")
					driver.dispatch(command.type === "start" ? { type: "start", rate: command.rate } : command);
			},
			start: (client) =>
				driver.start(
					{
						trace: callbacks.trace,
						transport: callbacks.transport,
						emit(event) {
							if (signal.aborted || driver.signal.aborted) return;
							switch (event.type) {
								case "input-ready":
									return callbacks.inputReady(event.trace);
								case "captured":
									return callbacks.captured(driver.capturedInput);
								case "stall":
									return callbacks.stalled();
								default:
									client.emit(event);
							}
						},
					},
					this.inputId,
					this.startMuted,
				),
		};
	}
	inputId = "";
	startMuted = false;
}
