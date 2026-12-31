import { destination, makeVoice, transcribe } from "./page-fetch.ts";

/** One lifetime for the sheet, one cancellable generation per take. */
export class VoiceDraft {
	readonly #owner = new AbortController();
	readonly target = destination(this.#owner.signal);
	#attempt = new AbortController();
	#saving = false;
	#saved = false;
	get signal() {
		return this.#owner.signal;
	}
	next() {
		this.#attempt.abort();
		this.#attempt = new AbortController();
		return AbortSignal.any([this.signal, this.#attempt.signal]);
	}
	async hear(audio: Uint8Array<ArrayBuffer>, signal: AbortSignal) {
		const target = await this.target;
		signal.throwIfAborted();
		const text = await transcribe(audio, target, signal);
		signal.throwIfAborted();
		return text;
	}
	async save(name: string, text: string, audio: Uint8Array<ArrayBuffer>) {
		if (this.#saving || this.#saved || this.signal.aborted) return;
		this.#saving = true;
		const signal = this.next();
		try {
			const target = await this.target;
			signal.throwIfAborted();
			const id = await makeVoice({ name, text, audio }, target, signal);
			signal.throwIfAborted();
			this.#saved = true;
			return id;
		} finally {
			this.#saving = false;
		}
	}
	close() {
		this.#owner.abort();
	}
}

export class EditableWords {
	#text = "";
	#edited = false;
	get text() {
		return this.#text;
	}
	edit(text: string) {
		this.#edited = true;
		this.#text = text;
	}
	align(text: string) {
		if (!this.#edited) this.#text = text;
		return this.#text;
	}
}
