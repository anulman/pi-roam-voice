import { HeadsetDuplex, keepDuplex, requestDuplex } from "./duplex.ts";
import type { DuplexClient, DuplexCommand, DuplexDriver } from "./duplex-contract.ts";
import { DuplexTransition } from "./duplex-transition.ts";
import { available, HeadsetActivation, observeMicrophone } from "./microphone.ts";
import { SpeechPlayback } from "./playback.ts";
import { echoCancellationFor } from "./policy.ts";
import type { VoiceSystem } from "./system.ts";

export type { DuplexDriver } from "./duplex-contract.ts";

type ExtendedMicAudioConstraints = MediaTrackConstraints & { latency?: ConstrainDouble };
/** pibot's microphone constraints; the echo canceller off for headphones (`echoCancellationFor`). */
const micAudioConstraints = (echoCancellation: boolean): ExtendedMicAudioConstraints => ({
	echoCancellation: { ideal: echoCancellation },
	noiseSuppression: { ideal: false },
	autoGainControl: { ideal: false },
	channelCount: { ideal: 1 },
	sampleRate: { ideal: 48000 },
	latency: { ideal: 0.02 },
});
/** How long `AudioContext.resume()` may take before the audio counts as blocked (it stays pending without a gesture). */
const RESUME_WAIT_MS = 1500;
/** A function, so that TypeScript does not keep a state narrowed across an `await`. */
const isRunning = (context: AudioContext): boolean => context.state === "running";

export function createDuplex(signal: AbortSignal, system: VoiceSystem): DuplexDriver {
	signal.throwIfAborted();
	return new Duplex(signal, system);
}
class Duplex implements DuplexDriver {
	readonly signal: AbortSignal;
	readonly #output: VoiceSystem;
	#client!: DuplexClient;
	#prepared = false;
	#running = false;
	#blocked = false;
	readonly #playback: SpeechPlayback;
	constructor(signal: AbortSignal, system: VoiceSystem) {
		this.signal = signal;
		this.#output = system;
		signal.addEventListener("abort", () => this.#release(), { once: true });
		this.#playback = new SpeechPlayback({
			system,
			log: (message) => this.#log(message),
			setMicInputBlockedUntil: (value) => this.#client.emit({ type: "ignore-until", value }),
			onSpeakingChange: () => this.#client.emit({ type: "speech" }),
			onPlaybackAudio: (samples, rate) => this.#client.emit({ type: "reference", samples, rate }),
			onLevel: (value) => this.#client.emit({ type: "level", value }),
			onStalled: (context) => {
				this.#log(`speech stalled: ${this.#describe(context)}`);
				if (this.#running) this.#blockAudio();
			},
			onContextState: (context) => {
				if (this.#retained?.headset && !isRunning(context)) this.#releaseDuplex();
				if (String(context.state) === "interrupted") this.#cancelReturn();
				this.#log(`playback context ${this.#describe(context)}`);
				if (this.#running && context.state === "running" && this.#blocked) {
					this.#blocked = false;
					this.#client.emit({ type: "ready" });
				}
			},
		});
	}
	#log(message: string) {
		this.#client.emit({ type: "log", message });
	}
	#update() {
		this.#client.emit({ type: "changed" });
	}
	get speaking() {
		return this.#playback.speaking;
	}
	get echoCancellation() {
		return this.#echoCancellation;
	}
	prepare(trusted: boolean) {
		this.signal.throwIfAborted();
		if (this.#prepared || this.#running || document.hidden) return;
		this.#prepared = true;
		this.#restoreAudio = requestDuplex();
		if (trusted && document.visibilityState === "visible") this.#output.begin();
	}
	policyGuard() {
		const prior = this.#restoreAudio;
		return () => {
			if (this.#running && prior === this.#restoreAudio) this.#releaseDuplex();
		};
	}
	dispatch(command: DuplexCommand) {
		if (!this.#running) return;
		switch (command.type) {
			case "start":
				return this.#playback.startPcmStream(command.rate);
			case "finish":
				return void this.#playback.finishPcmStream();
			case "agent":
				return this.#playback.pushPcmAudio(command.pcm, command.rate);
			case "human":
				return this.#playback.pushHumanAudio(command.id, command.pcm, command.rate);
			case "cancel":
				return command.bargeIn
					? this.#playback.cancelSpeechForBargeIn()
					: this.#playback.cancelSpeech(command.reason);
			case "unblock":
				return this.#unblock();
			case "mute":
				return this.#setMuted(command.muted, false);
			case "return":
				return this.#activation.rejoin();
			case "deny":
				return this.#cancelReturn();
			case "disconnect":
				if (this.#client.transport().owner && this.#deviceMuted && this.#activation.pending) {
					this.#client.trace()("voice.activate.wait-room");
					if (this.#joining) this.#disconnectInput();
				} else {
					this.#cancelReturn();
					this.#headset.cancel();
					if (command.forbidden || this.#retained) this.#releaseDuplex();
				}
		}
	}
	#micStream: MediaStream | undefined;
	#inputId?: string;
	get capturedInput() {
		return this.#micStream?.getAudioTracks()[0]?.getSettings()?.deviceId;
	}
	#restoreAudio: (() => void) | undefined;
	/** Whether the microphone runs with the browser's echo canceller (off while the output is headphones). */
	#echoCancellation = true;
	/** The microphone being reopened for another output, so device changes reopen it one after another. */
	#reopening: Promise<void> = Promise.resolve();
	#micAudioContext: AudioContext | undefined;
	#micSource: MediaStreamAudioSourceNode | undefined;
	#micProcessor: ScriptProcessorNode | undefined;
	/** The microphone is muted (each start begins unmuted). */
	#muted = false;
	#deviceMuted = false;
	#unobserve?: () => void;
	readonly #activation = new HeadsetActivation();
	#joining = false;
	readonly #onDevices = (): void => {
		this.#followOutput();
	};
	#switch?: { start: number; returned: boolean };
	readonly #onHide = (event: Event): void => {
		if (event.type === "pagehide") {
			this.#switch = undefined;
			this.#headset.cancel();
		} else if (document.hidden && (!this.#switch || this.#switch.returned))
			this.#switch = { start: Date.now(), returned: false };
		this.#transition.hidden(event.type !== "pagehide" && document.hidden);
		if (event.type === "pagehide" && this.#retained) this.#releaseDuplex();
		if (!this.#joining || event.type === "pagehide") this.#cancelReturn();

		if (document.hidden || !this.#running) return;
		if (this.#switch) this.#switch.returned = true;
		this.#checkContext(this.#micAudioContext);
		if (this.#micAudioContext !== this.#playback.existingContext) this.#checkContext(this.#playback.existingContext);
	};
	readonly #headset = new HeadsetDuplex();
	readonly #transition = new DuplexTransition(() => this.#restorePolicy());
	#retained?: ReturnType<typeof keepDuplex>;

	#endRetention() {
		this.#retained?.lifetime.abort();
		this.#retained = undefined;
	}

	readonly #trackMuted = () => {
		this.#client.trace()("voice.track-alone.signal");
		const held = this.#retained;
		if (held) {
			if (!held.expectMute || !held.valid()) return this.#releaseDuplex();
			held.expectMute = false;
			return;
		}
		if (!this.#restoreAudio) return;
		const track = this.#micStream?.getAudioTracks()[0],
			lease = this.#output.attached();
		if (lease) this.#headset.mute(track, this.#restoreAudio, lease, false);
		this.#transition.muted(track, lease);
	};

	readonly #releaseDuplex = () => {
		this.#client.trace()("voice.release-policy");
		if (this.#retained) {
			this.#endRetention();
			this.#cancelReturn();
		}
		this.#headset.cancel();
		this.#restorePolicy();
	};
	#restorePolicy() {
		this.#transition.clear();
		this.#restoreAudio?.();
		this.#restoreAudio = undefined;
	}

	#followTrack(stream: MediaStream): void {
		const track = stream.getAudioTracks()[0];
		if (!track || track.readyState !== "live" || track.muted || !track.enabled) this.#releaseDuplex();
		track?.addEventListener("ended", this.#releaseDuplex);
		track?.addEventListener("mute", this.#trackMuted);
	}

	#unfollowTrack(): void {
		this.#headset.cancel();
		this.#transition.hidden(false);
		const track = this.#micStream?.getAudioTracks()[0];
		track?.removeEventListener("ended", this.#releaseDuplex);
		track?.removeEventListener("mute", this.#trackMuted);
	}

	#cancelReturn() {
		this.#activation.cancel();
		if (this.#joining) {
			this.#client.trace()("voice.cancel-return");
			this.#disconnectInput();
			this.#update();
		}
	}

	readonly #device = (muted: boolean) => {
		this.#client.trace()(muted ? "voice.device-mute" : "voice.activate");
		if (!this.#running) return;
		this.#cancelReturn();
		if (muted) {
			if (!this.#muted || this.#deviceMuted) {
				this.#setMuted(true, true);
			}
			return;
		}
		const track = this.#micStream?.getAudioTracks()[0];
		const trace = this.#client.trace();
		if (!this.#deviceMuted || !track) {
			trace("voice.activate.ineligible");
			return;
		}
		if (this.#micAudioContext?.state !== "running") {
			trace("voice.context-gap.action");
			return;
		}
		if (this.#client.transport().awaiting || !this.#ready()) trace("voice.transport-gap.action");
		if ((this.#client.transport().awaiting || !this.#ready()) && !this.#client.transport().owner) return;
		const lease = this.#output.attached();
		this.#activation.pair(
			track,
			lease,
			(valid) => {
				if (
					!this.#deviceMuted ||
					!this.#running ||
					this.#micAudioContext?.state !== "running" ||
					this.#output.attached() !== lease ||
					track !== this.#micStream?.getAudioTracks()[0]
				) {
					this.#miss("track", trace);
					trace("voice.cancel-return.stale");
					return this.#activation.cancel();
				}
				if (this.#client.transport().awaiting || !this.#ready()) {
					trace("voice.transport-gap.track");
					trace("voice.activate.wait-room");
					return;
				}
				if (lease && !this.#restoreAudio) this.#restoreAudio = this.#headset.take(track);
				this.#connectInput(
					() => valid() && this.#output.attached() === lease && track === this.#micStream?.getAudioTracks()[0],
					trace,
				);
			},
			trace,
		);
	};

	#miss(edge: "action" | "track" | "processor", trace = this.#client.trace()) {
		if (this.#micAudioContext?.state !== "running") trace(`voice.context-gap.${edge}`);
		if (!this.#client.transport().online) trace(`voice.transport-gap.${edge}`);
	}
	#ready() {
		return this.#running && this.#micAudioContext?.state === "running" && this.#client.transport().online;
	}

	#disconnectInput() {
		this.#joining = false;
		const processor = this.#micProcessor;
		this.#micProcessor = undefined;
		if (processor) {
			processor.onaudioprocess = null;
			processor.disconnect();
		}
		this.#micSource?.disconnect();
		this.#micSource = undefined;
	}

	#connectInput(authorized?: () => boolean, trace = this.#client.trace()) {
		const context = this.#micAudioContext,
			stream = this.#micStream;
		if (!stream || !context) return;
		this.#disconnectInput();
		try {
			const source = context.createMediaStreamSource(stream);
			this.#micSource = source;
			const processor = context.createScriptProcessor(1024, 1, 1);
			this.#micProcessor = processor;
			this.#joining = !!authorized;
			if (authorized) trace("voice.admit.joining");
			let first = true;
			this.#client.emit({ type: "input-ready", trace });
			processor.onaudioprocess = (event) => {
				if (processor !== this.#micProcessor || !this.#running) return;
				if (authorized) {
					if (this.#deviceMuted && this.#client.transport().owner && !this.#client.transport().online) {
						trace("voice.transport-gap.processor");
						this.#disconnectInput();
						return;
					}
					if (
						(this.#retained && !this.#retained.valid()) ||
						!this.#ready() ||
						!authorized() ||
						!available(this.#micStream?.getAudioTracks()[0])
					) {
						this.#miss("processor", trace);
						trace("voice.cancel-return.processor");
						if (this.#retained) this.#releaseDuplex();
						else this.#cancelReturn();
						return;
					}
					this.#endRetention();
					this.#joining = false;
					authorized = undefined;
					this.#activation.cancel();
					this.#deviceMuted = false;
					this.#muted = false;
					this.#log("microphone unmuted");
					trace("voice.commit");
					this.#update();
				}
				if (this.#muted || processor !== this.#micProcessor || !available(this.#micStream?.getAudioTracks()[0]))
					return;
				if (first) {
					first = false;
					trace("voice.admit");
				}
				const input = event.inputBuffer.getChannelData(0);
				this.#client.emit({ type: "input", samples: input, rate: event.inputBuffer.sampleRate });
			};
			source.connect(processor);
			processor.connect(context.destination);
			if (this.#joining) this.#update();
		} catch (error) {
			this.#client.emit({ type: "error", error });
		}
	}

	get inputRequested() {
		return !this.#muted || this.#joining;
	}
	/** The microphone is muted: this person stays in the room and hears it, but sends nothing. */
	get muted(): boolean {
		return this.#muted;
	}
	#setMuted(muted: boolean, headset: boolean) {
		if (!this.#running) return;
		if (muted) {
			this.#activation.cancel();
			this.#deviceMuted = headset;
			this.#disconnectInput();
			this.#endRetention();
			const track = this.#micStream?.getAudioTracks()[0];
			const lease = this.#output.attached();
			if (track && this.#restoreAudio && this.#ready())
				this.#retained = keepDuplex(this.#restoreAudio, track, this.#releaseDuplex, lease, headset);
			if (!this.#retained && !this.#headset.playing) {
				if (headset && lease && this.#ready()) {
					this.#headset.mute(track, this.#restoreAudio, lease, true);
					this.#headset.playback();
					this.#restorePolicy();
				} else this.#releaseDuplex();
			}
			if (this.#muted) {
				this.#update();
				return;
			}
			this.#muted = true;
			this.#log("microphone muted");
		} else if (!this.#muted) return;

		if (muted) {
			this.#client.emit({ type: "muted" });
		} else {
			const track = this.#micStream?.getAudioTracks()[0];
			if (!available(track)) return;
			if (!document.hidden && this.#micAudioContext?.state === "suspended") {
				this.#unblock();
				return;
			}
			if (!this.#ready()) return;
			this.#headset.cancel();
			if (!document.hidden && !this.#restoreAudio) this.#restoreAudio = requestDuplex();
			this.#activation.cancel();
			const lease = this.#output.attached();
			this.#connectInput(
				() =>
					!lease?.aborted && this.#output.attached() === lease && track === this.#micStream?.getAudioTracks()[0],
			);
			return;
		}
		this.#update();
	}

	#probe?: Promise<void>;
	probe(inputId?: string) {
		this.signal.throwIfAborted();
		if (this.#running || document.hidden) throw new DOMException("Inactive", "InvalidStateError");
		const audio: MediaTrackConstraints = inputId ? { deviceId: { exact: inputId } } : {};
		this.#probe ??= this.#output.capture(audio).then((stream) => {
			for (const track of stream.getTracks()) track.stop();
		});
		return this.#probe;
	}
	async start(client: DuplexClient, inputId?: string) {
		this.signal.throwIfAborted();
		if (this.#running || document.hidden) throw new DOMException("Inactive", "InvalidStateError");
		this.#client = client;
		this.#inputId = inputId || undefined;
		this.#running = true;
		if (this.#probe) {
			await this.#probe;
			this.signal.throwIfAborted();
			if (document.hidden) throw new DOMException("Inactive", "InvalidStateError");
		}
		const trace = client.trace();
		addEventListener("pagehide", this.#onHide);
		document.addEventListener("visibilitychange", this.#onHide);
		const micStream = await this.#openMicrophone(true);
		if (!this.#running) {
			for (const track of micStream.getTracks()) track.stop();
			return;
		}
		this.#micStream = micStream;
		this.#followTrack(micStream);
		this.#client.emit({ type: "captured" });
		this.#unobserve = observeMicrophone(this.#device);
		trace(this.#unobserve ? "voice.wire" : "voice.wire.absent");
		const micAudioContext = this.#output.context();
		this.#micAudioContext = micAudioContext;
		if (!this.#muted) this.#connectInput();
		if (!this.#running) return;
		// The playback context only now, after the microphone opened, as p2 does: made before it, Android's and iOS's
		// echo cancellation leave the agent's speech in the microphone (the output opens outside the call's audio
		// mode). Still within the tap's activation where the permission was given before: unlocked now; else the
		// audio waits for the next tap (`audioBlocked`).
		this.#playback.unlock();
		const output = this.#playback.existingContext;
		if (output)
			this.#output.attach(output, () =>
				this.#running && this.muted && this.#playback.existingContext === output
					? this.#headset.playbackSignal
					: undefined,
			);

		this.#log(`local STT started: ${micAudioContext.state}`);
		// A suspended microphone context stops the microphone (its processor no longer runs).
		micAudioContext.addEventListener("statechange", this.#micChange);
		// Where the sound goes (labels are readable once the microphone is allowed), now and on every change.
		this.#followOutput();
		navigator.mediaDevices.addEventListener("devicechange", this.#onDevices);
		this.#checkContext(this.#micAudioContext);
	}

	readonly #micChange = () => {
		const micAudioContext = this.#micAudioContext;
		if (!micAudioContext || !this.#running) return;
		this.#client.trace()(isRunning(micAudioContext) ? "voice.mic.running" : "voice.mic.not-running");
		this.#log(`mic context ${micAudioContext.state}`);
		if (!isRunning(micAudioContext)) {
			if (this.#retained?.headset) this.#releaseDuplex();
			else this.#cancelReturn();
		}
		this.#checkContext(micAudioContext);
	};
	#unblock(): void {
		const mic = this.#micAudioContext;
		const canResume =
			!this.#muted ||
			(!document.hidden && mic?.state === "suspended" && available(this.#micStream?.getAudioTracks()[0]));
		const output = this.#playback.existingContext;

		const allowOutput = output && this.#output.beforeResume(true);
		const contexts = new Set<AudioContext>();
		if (allowOutput) contexts.add(output);
		if (canResume && mic && mic !== output) contexts.add(mic);
		for (const context of contexts)
			void this.#output
				.resume(context)
				.catch(() => {})
				.then(() => this.#checkContext(context));
	}
	#release() {
		if (!this.#running) {
			this.#restorePolicy();
			return;
		}
		this.#running = false;
		this.#switch = undefined;
		this.#unfollowTrack();
		this.#releaseDuplex();
		this.#activation.cancel();
		this.#unobserve?.();
		this.#unobserve = undefined;
		this.#deviceMuted = false;
		this.#playback.close();
		this.#disconnectInput();
		for (const track of this.#micStream?.getTracks() ?? []) track.stop();
		this.#micStream = undefined;
		this.#inputId = undefined;
		if (this.#micAudioContext) {
			this.#micAudioContext.removeEventListener("statechange", this.#micChange);
			this.#output.close(this.#micAudioContext);
		}
		this.#micAudioContext = undefined;
		removeEventListener("pagehide", this.#onHide);
		document.removeEventListener("visibilitychange", this.#onHide);
		navigator.mediaDevices?.removeEventListener("devicechange", this.#onDevices);
	}
	/** A context that does not run is resumed if it can be; else the audio counts as blocked. */
	#checkContext(context: AudioContext | undefined): void {
		if (!context || !this.#running) return;
		if (isRunning(context)) {
			if (!this.#blocked) return;
			const playback = this.#playback.existingContext;
			if (this.#micAudioContext && !isRunning(this.#micAudioContext)) return;
			if (playback && !isRunning(playback)) return;
			this.#blocked = false;
			this.#client.emit({ type: "ready" });
			return;
		}
		if (context === this.#micAudioContext && this.#muted) return;
		const pending = this.#switch?.returned ? undefined : this.#switch;
		void this.#resume(context).then((running) => {
			if (
				!running &&
				this.#running &&
				!isRunning(context) &&
				((context === this.#micAudioContext && !this.#muted) || context === this.#playback.existingContext)
			)
				this.#blockAudio(context, pending !== undefined && pending === this.#switch);
		});
	}

	/** Whether `context` runs, resuming it if it can (without a gesture `resume()` may stay pending). */
	async #resume(context: AudioContext): Promise<boolean> {
		if (isRunning(context)) return true;
		if (context === this.#playback.existingContext && !this.#output.beforeResume(false)) {
			if (!this.#switch?.returned && this.#canWait())
				await new Promise<void>((resolve) => setTimeout(resolve, RESUME_WAIT_MS));
			return isRunning(context);
		}
		const started = performance.now();
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			this.#output.resume(context).catch(() => {}),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, RESUME_WAIT_MS);
			}),
		]);
		clearTimeout(timer);
		this.#log(`resume: ${context.state} after ${Math.round(performance.now() - started)} ms`);
		return isRunning(context);
	}

	#canWait(): boolean {
		if (
			!this.#output.attached() ||
			(!this.#restoreAudio && !this.#headset.playing) ||
			!this.#playback.speaking ||
			!this.#switch
		)
			return false;
		const elapsed = Date.now() - this.#switch.start;
		try {
			const session = (navigator as Navigator & { audioSession?: { type: string; state: string } }).audioSession;
			return (
				elapsed >= 0 &&
				elapsed < 12000 &&
				(session?.type === "play-and-record" || this.#headset.playing) &&
				session?.state === "active" &&
				navigator.mediaSession?.playbackState !== "paused"
			);
		} catch {
			return false;
		}
	}
	/** Audio cannot play (or the microphone not run): a playing answer may survive a brief switch. */
	#blockAudio(context?: AudioContext, switching = false): void {
		this.#log("audio blocked");
		const output = this.#playback.existingContext;
		if (
			!switching ||
			!context ||
			context !== this.#micAudioContext ||
			!output ||
			!isRunning(output) ||
			!this.#canWait()
		)
			this.#client.emit({ type: "stall" });
		this.#blocked = true;
		this.#client.emit({ type: "blocked" });
	}
	async #openMicrophone(echoCancellation: boolean): Promise<MediaStream> {
		const id = this.#inputId;
		const constraints = micAudioConstraints(echoCancellation);
		if (id) constraints.deviceId = { exact: id };
		const stream = await this.#output.capture(constraints);
		try {
			const [track] = stream.getAudioTracks();
			await track?.applyConstraints(constraints).catch(() => this.#log("mic constraint apply failed"));
			if (id && track?.getSettings().deviceId !== id)
				throw new DOMException("Selected input unavailable", "OverconstrainedError");
			return stream;
		} catch (error) {
			for (const track of stream.getTracks()) track.stop();
			throw error;
		}
	}
	/** Whether the default output wants the echo canceller (see `echoCancellationFor`); on when it cannot tell. */
	async #echoCancellationWanted(): Promise<boolean> {
		try {
			return echoCancellationFor(await navigator.mediaDevices.enumerateDevices());
		} catch {
			return true;
		}
	}

	/**
	 * Reopens the microphone when the output changed between headphones and speakers: the echo canceller is a property
	 * of the capture, which Chrome does not change on a running track. The new stream feeds the same processor; the
	 * old one stops once it is replaced.
	 */
	#followOutput(): void {
		const initial = this.#micProcessor;
		const current = () =>
			this.#running &&
			!this.#muted &&
			!document.hidden &&
			initial === this.#micProcessor &&
			available(this.#micStream?.getAudioTracks()[0]);
		if (!current()) return;
		this.#reopening = this.#reopening.then(async () => {
			const wanted = await this.#echoCancellationWanted();
			const context = this.#micAudioContext;
			const processor = this.#micProcessor;
			if (!current() || !context || !processor || wanted === this.#echoCancellation) return;
			if (this.#inputId) {
				const actual = this.#micStream?.getAudioTracks()[0]?.getSettings();
				if (actual?.deviceId === this.#inputId && actual.echoCancellation === wanted) {
					this.#echoCancellation = wanted;
					return;
				}
			}
			this.#log(
				`output ${wanted ? "is a speaker" : "is headphones"}: microphone echo cancellation ${wanted ? "on" : "off"}`,
			);
			let stream: MediaStream;
			try {
				stream = await this.#openMicrophone(wanted);
			} catch {
				this.#log("microphone reopen failed");
				return;
			}
			if (!current() || this.#micAudioContext !== context || this.#micProcessor !== processor) {
				for (const track of stream.getTracks()) track.stop();
				return;
			}
			const source = context.createMediaStreamSource(stream);
			source.connect(processor);
			this.#unfollowTrack();
			this.#micSource?.disconnect();
			for (const track of this.#micStream?.getTracks() ?? []) track.stop();
			this.#micSource = source;
			this.#micStream = stream;
			this.#followTrack(stream);
			this.#client.emit({ type: "captured" });
			this.#echoCancellation = wanted;
		});
	}
	#describe(context: AudioContext): string {
		const latency = (seconds: number | undefined) => (seconds === undefined ? "?" : Math.round(seconds * 1000));
		return `${context.state} ${context.sampleRate} Hz, latency ${latency(context.baseLatency)}+${latency(context.outputLatency)} ms`;
	}
}

export async function preview(signal: AbortSignal, system: VoiceSystem, bytes: Promise<ArrayBuffer>) {
	signal.throwIfAborted();
	const context = system.context();
	let source: AudioBufferSourceNode | undefined;
	let ended: (() => void) | undefined;
	const stop = () => {
		source?.disconnect();
		ended?.();
	};
	signal.addEventListener("abort", stop, { once: true });
	try {
		void system.resume(context).catch(() => {});
		const data = await bytes;
		signal.throwIfAborted();
		const buffer = await context.decodeAudioData(data);
		signal.throwIfAborted();
		const sample = context.createBufferSource();
		source = sample;
		sample.buffer = buffer;
		sample.connect(system.destination(context));
		await new Promise<void>((resolve) => {
			ended = resolve;
			sample.onended = () => resolve();
			sample.start();
		});
	} finally {
		signal.removeEventListener("abort", stop);
		source?.disconnect();
		system.close(context);
	}
}
