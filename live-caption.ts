import { Pcm16kResampler } from "./voice/barge-in.ts";

/** The capture's own transcription channel. Never connects again or submits anything. */
export class LiveCaption {
	readonly #pcm = new Pcm16kResampler();
	readonly #pending: Int16Array[] = [];
	#bytes = 0;
	#closed = false;
	#ready = false;
	#committed = "";
	readonly #interims: string[] = [];
	readonly #socket: WebSocket;
	readonly #lost: () => void;
	readonly #timeout: ReturnType<typeof setTimeout>;
	constructor(socket: WebSocket, changed: (text: string) => void, lost: () => void) {
		this.#socket = socket;
		this.#lost = lost;
		this.#timeout = setTimeout(() => this.#fail(), 10000);
		socket.onerror = socket.onclose = () => this.#fail();
		socket.onmessage = (event) => {
			if (this.#closed) return;
			try {
				const { type, text, ahead = 0 } = JSON.parse(event.data);
				if (type === "ready" && !this.#ready) {
					clearTimeout(this.#timeout);
					this.#ready = true;
					for (const chunk of this.#pending.splice(0)) this.#write(chunk);
					return;
				}
				if (!this.#ready || typeof text !== "string" || (type !== "interim" && type !== "final"))
					return this.#fail();
				if (!Number.isSafeInteger(ahead) || ahead < 0 || ahead > 256) return this.#fail();
				const next = [this.#committed, text.trim()].filter(Boolean).join(" ");
				if (type === "final") this.#committed = next;
				if (type === "interim") this.#interims[ahead] = text.trim();
				else this.#interims.shift();
				changed([this.#committed, ...this.#interims].filter(Boolean).join(" "));
			} catch {
				this.#fail();
			}
		};
	}
	get disconnected() {
		return this.#closed || this.#socket.readyState >= 2;
	}
	get ready() {
		return this.#ready && !this.#closed && this.#socket.readyState === 1;
	}
	push(input: Float32Array, rate: number) {
		if (this.#closed) return;
		const pcm = this.#pcm.push(input, rate);
		if (this.#ready) return this.#write(pcm);
		this.#bytes += pcm.byteLength;
		this.#pending.push(pcm);
		// Speech accepts a two-second burst. Leave headroom for the next live callback.
		while (this.#bytes > 32000 && this.#pending.length > 1) this.#bytes -= this.#pending.shift()!.byteLength;
	}
	#write(chunk: Int16Array) {
		if (!this.ready || this.#socket.bufferedAmount > 32000) return this.#fail();
		try {
			for (let offset = 0; offset < chunk.length; offset += 8000)
				this.#socket.send(chunk.slice(offset, offset + 8000));
		} catch {
			this.#fail();
		}
	}
	#fail() {
		if (this.#closed) return;
		this.close();
		this.#lost();
	}
	close() {
		if (this.#closed) return;
		this.#closed = true;
		clearTimeout(this.#timeout);
		this.#pending.length = 0;
		this.#socket.close();
	}
}
