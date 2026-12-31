// The microphone while a voice is recorded: its samples as they are, without the browser's echo and noise filters, which
// would be heard in the voice, and how loud it is now.

import { available, observeMicrophone } from "./voice/microphone.ts";
export type Capture = {
	/** How loud it is, 0 to 1. */
	level(): number;
	/** Seconds so far. */
	seconds(): number;
	/** Ends it: all of it, and its rate. */
	stop(): Promise<{ readonly samples: Float32Array<ArrayBuffer>; readonly rate: number }>;
	/** Ends it now; nothing is kept. */
	drop(): void;
};

/** Starts recording; call in a tap. Refused as `getUserMedia` refuses. */
export async function capture(
	signal: AbortSignal,
	lost: () => void,
	deviceId?: string,
	frame?: (samples: Float32Array, rate: number) => void,
): Promise<Capture> {
	signal.throwIfAborted();
	const context = new AudioContext();
	let stream: MediaStream | undefined;
	let tap: ScriptProcessorNode | undefined;
	const lifetime = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let unobserve: (() => void) | undefined;
	const drop = () => {
		clearTimeout(timer);
		unobserve?.();
		unobserve = undefined;
		lifetime.abort();
		signal.removeEventListener("abort", drop);
		if (tap) tap.onaudioprocess = null;
		for (const track of stream?.getTracks() ?? []) track.stop();
		stream = undefined;
		void context.close().catch(() => {});
	};
	const cancel = () => {
		if (lifetime.signal.aborted) return;
		drop();
		lost();
	};
	signal.addEventListener("abort", drop, { once: true });
	try {
		stream = await navigator.mediaDevices.getUserMedia({
			audio: {
				...(deviceId ? { deviceId: { exact: deviceId } } : {}),
				echoCancellation: false,
				noiseSuppression: false,
				autoGainControl: false,
				channelCount: 1,
			},
		});
		signal.throwIfAborted();
		const track = stream.getAudioTracks()[0];
		const valid = () => available(track) && (!deviceId || track?.getSettings().deviceId === deviceId);
		if (!track || !valid()) throw new DOMException("Microphone unavailable", "NotReadableError");
		const options = { signal: lifetime.signal };
		track.addEventListener("mute", cancel, options);
		track.addEventListener("ended", cancel, options);
		unobserve = observeMicrophone((muted) => {
			if (muted) cancel();
		});
		timer = setTimeout(cancel, 32_000);
		await context.resume();
		lifetime.signal.throwIfAborted();
		signal.throwIfAborted();
		const source = context.createMediaStreamSource(stream);
		tap = context.createScriptProcessor(4096, 1, 1);
		const chunks: Float32Array[] = [];
		let count = 0;
		let level = 0;
		tap.onaudioprocess = ({ inputBuffer }) => {
			if (lifetime.signal.aborted) return;
			if (!valid()) return cancel();
			const samples = inputBuffer.getChannelData(0).slice(0, 30 * context.sampleRate - count);
			if (!samples.length) return;
			frame?.(samples, context.sampleRate);
			chunks.push(samples);
			count += samples.length;
			const rms = Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
			// As an ear hears it: 60 dB from nothing to full.
			level = Math.max(0, Math.min(1, 1 + Math.log10(Math.max(rms * 3, 1e-6)) / 3));
		};
		source.connect(tap);
		// Without a way out it isn't called; it lets nothing through.
		tap.connect(context.destination);

		return {
			level: () => level,
			seconds: () => count / context.sampleRate,
			stop: async () => {
				signal.throwIfAborted();
				lifetime.signal.throwIfAborted();
				if (!valid()) {
					cancel();
					throw new DOMException("Microphone unavailable", "NotReadableError");
				}
				drop();
				const samples = new Float32Array(count);
				let at = 0;
				for (const chunk of chunks) {
					samples.set(chunk, at);
					at += chunk.length;
				}
				return { samples, rate: context.sampleRate };
			},
			drop,
		};
	} catch (error) {
		drop();
		throw error;
	}
}
