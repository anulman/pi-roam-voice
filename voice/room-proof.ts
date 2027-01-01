export const prefix = "pi-room-proof:";
export type Monitor = {
	pageIndependent?(): boolean;
	check(): boolean;
	hold(): boolean;
	verify(signal?: AbortSignal): Promise<boolean>;
	release(): void;
};
export class RoomProof {
	#state: "idle" | "enrolling" | "ready" | "held" | "verified" | "ended" = "idle";
	#pending?: { nonce: string; resolve: (ok: boolean) => void };
	get held() {
		return this.#state === "held" || this.#state === "verified";
	}
	get enrolled() {
		return this.#state === "ready" || this.held;
	}
	enroll(socket: WebSocket) {
		if (this.#state !== "idle") return;
		this.#state = "enrolling";
		socket.send(`${prefix}enroll`);
	}
	hold() {
		if (this.#state !== "ready") return false;
		this.#state = "held";
		return true;
	}
	verify(socket: WebSocket) {
		if (this.#state !== "held" || this.#pending) return Promise.resolve(false);
		return new Promise<boolean>((resolve) => {
			const nonce = crypto.randomUUID();
			this.#pending = { nonce, resolve };
			if (socket.readyState === WebSocket.OPEN) socket.send(prefix + nonce);
		});
	}
	receive(value: string) {
		if (this.#state === "enrolling" && value === "ready") {
			this.#state = "ready";
			return true;
		}
		if (this.#state === "held" && this.#pending?.nonce === value) {
			this.#state = "verified";
			this.#pending.resolve(true);
			this.#pending = undefined;
			return true;
		}
		this.end();
		return false;
	}
	release() {
		if (this.#state !== "verified") throw Error("Room unavailable");
		this.#state = "ready";
	}
	end() {
		this.#state = "ended";
		this.#pending?.resolve(false);
		this.#pending = undefined;
	}
}
