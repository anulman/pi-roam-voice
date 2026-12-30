import type { DuplexDriver } from "./duplex-contract.ts";
import { LocalDuplex } from "./local-duplex.ts";

export type VoiceMedia = {
	openDuplex(signal: AbortSignal): DuplexDriver;
	preview(signal: AbortSignal, load: () => Promise<ArrayBuffer>): Promise<void>;
};

export const localMedia: VoiceMedia = {
	openDuplex: (signal) => new LocalDuplex(signal),
	async preview(signal, load) {
		signal.throwIfAborted();
		const context = new AudioContext();
		void context.resume().catch(() => {});
		let source: AudioBufferSourceNode | undefined;
		let ended: (() => void) | undefined;
		const stop = () => {
			ended?.();
			try {
				source?.stop();
			} catch {}
			void context.close().catch(() => {});
		};
		signal.addEventListener("abort", stop, { once: true });
		try {
			const buffer = await context.decodeAudioData(await load());
			if (signal.aborted) return;
			source = context.createBufferSource();
			source.buffer = buffer;
			source.connect(context.destination);
			const done = new Promise<void>((resolve) => {
				ended = resolve;
			});
			source.onended = () => ended?.();
			source.start();
			await done;
		} finally {
			signal.removeEventListener("abort", stop);
			if (!signal.aborted) stop();
		}
	},
};
