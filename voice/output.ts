import type { ProviderDevices } from "./devices.ts";
import type { DuplexDriver } from "./duplex-contract.ts";
import { createDuplex } from "./local-duplex.ts";
import { standalone } from "./system.ts";

export type OutputParticipant = {
	readonly continuity?: { readonly state: "live" | "held" | "closed"; subscribe(listener: () => void): () => void };
	monitor?(signal: AbortSignal, proof: import("./room-proof.ts").Monitor): void;
	devices?: ProviderDevices;
	openDuplex(signal: AbortSignal): DuplexDriver;
	preview(owner: AbortSignal, source: Promise<ArrayBuffer>): Promise<void>;
};

export class OutputParticipation {
	participant?: OutputParticipant | null;
	#owner?: AbortController;
	driver?: DuplexDriver;
	#timer?: ReturnType<typeof setTimeout>;
	async probe(inputId: string) {
		const driver = this.driver ?? this.#open();
		try {
			await driver.probe(inputId);
		} finally {
			if (driver === this.driver && !this.#timer && !this.#started) this.cancel();
		}
	}
	#started = false;
	start() {
		this.#started = true;
		return this.#open();
	}
	prepare(trusted: boolean) {
		this.cancel();
		if (!trusted || !this.participant || document.visibilityState !== "visible") return;
		try {
			this.#open().prepare(true);
			this.#timer = setTimeout(this.cancel, 10000);
			document.addEventListener("visibilitychange", this.cancel);
			window.addEventListener("pagehide", this.cancel);
		} catch {
			this.cancel();
		}
	}
	#clear() {
		if (!this.#timer) return;
		clearTimeout(this.#timer);
		this.#timer = undefined;
		document.removeEventListener("visibilitychange", this.cancel);
		window.removeEventListener("pagehide", this.cancel);
	}
	#open() {
		this.#clear();
		if (this.participant === null) throw new DOMException("Audio unavailable", "InvalidStateError");
		if (this.driver) return this.driver;
		const controller = new AbortController();
		this.#owner = controller;
		this.driver = this.participant
			? this.participant.openDuplex(controller.signal)
			: createDuplex(controller.signal, standalone);
		this.driver.signal.throwIfAborted();
		return this.driver;
	}
	cancel = () => {
		this.#clear();
		this.driver = undefined;
		this.#started = false;
		const owner = this.#owner;
		this.#owner = undefined;
		owner?.abort();
	};
}
