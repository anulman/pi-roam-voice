import { keepDuplex, requestDuplex } from "./duplex.ts";
import type { DuplexClient, DuplexCommand, DuplexDriver } from "./duplex-contract.ts";
import { available, HeadsetActivation, observeMicrophone } from "./microphone.ts";
import { SpeechPlayback } from "./playback.ts";
import { echoCancellationFor } from "./policy.ts";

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

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class LocalDuplex implements DuplexDriver {
	readonly #signal: AbortSignal;
	#client!: DuplexClient;
	#micStream: MediaStream | undefined;
	#restoreAudio: (() => void) | undefined;
	/** Whether the microphone runs with the browser's echo canceller (off while the output is headphones). */
	#echoCancellation = true;
	/** The microphone being reopened for another output, so device changes reopen it one after another. */
	#reopening: Promise<void> = Promise.resolve();
	#micAudioContext: AudioContext | undefined;
	#micSource: MediaStreamAudioSourceNode | undefined;
	#micProcessor: ScriptProcessorNode | undefined;
	#muted = false;
	#deviceMuted = false;
	#unobserve?: () => void;
	readonly #activation = new HeadsetActivation();
	#joining = false;
	readonly #onDevices = (): void => {
		void this.#logDevices();
		this.#followOutput();
	};

	constructor(signal: AbortSignal) {
		this.#signal = signal;
		signal.addEventListener("abort", () => this.#release(), { once: true });
	}

	#log(message: string) {
		this.#client.emit({ type: "log", message });
	}

	#update() {
		this.#client.emit({ type: "changed" });
	}

	get leftMs() {
		return this.#playback.leftMs;
	}
	sentenceArrived(more: boolean) {
		this.#playback.sentenceArrived(more);
	}
	get speaking() {
		return this.#playback.speaking;
	}

	get echoCancellation() {
		return this.#echoCancellation;
	}

	policyGuard() {
		const duplex = this.#restoreAudio;
		return () => {
			if (duplex === this.#restoreAudio) this.#releaseDuplex();
		};
	}

	dispatch(command: DuplexCommand) {
		if (this.#signal.aborted) return;
		switch (command.type) {
			case "start":
				return this.#playback.startPcmStream(command.rate, command.voice);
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
			case "disconnect":
				this.#cancelReturn();
				if (command.forbidden || this.#retained) this.#releaseDuplex();
				return;
			case "visibility":
				if (command.pagehide && this.#retained) this.#releaseDuplex();
				if (!this.#joining || command.pagehide) this.#cancelReturn();
				if (document.visibilityState !== "hidden") {
					this.#checkContext(this.#micAudioContext);
					this.#checkContext(this.#playback.existingContext);
				}
				return;
			case "check":
				return this.#checkContext(this.#micAudioContext);
		}
	}

	readonly #playback = new SpeechPlayback({
		log: (message) => this.#log(message),
		setMicInputBlockedUntil: (value) => this.#client.emit({ type: "ignore-until", value }),
		onSpeakingChange: () => this.#client.emit({ type: "speech" }),
		onPlaybackAudio: (samples, rate) => this.#client.emit({ type: "reference", samples, rate }),
		onLevel: (value) => this.#client.emit({ type: "level", value }),
		onStalled: (context) => {
			this.#log(`speech stalled: ${this.#describe(context)}`);
			if (!this.#signal.aborted) this.#blockAudio();
		},
		onContextState: (context) => {
			if (this.#retained && !isRunning(context)) this.#releaseDuplex();
			this.#log(`playback context ${this.#describe(context)}`);
			if (!this.#signal.aborted && context.state === "running") {
				this.#client.emit({ type: "ready" });
			}
		},
	});

	#retained?: ReturnType<typeof keepDuplex>;

	#endRetention() {
		this.#retained?.lifetime.abort();
		this.#retained = undefined;
	}

	readonly #trackMuted = () => {
		const held = this.#retained;
		if (!held?.expectMute || !held.valid()) return this.#releaseDuplex();
		held.expectMute = false;
	};

	readonly #releaseDuplex = () => {
		if (this.#retained) {
			this.#endRetention();
			this.#cancelReturn();
		}
		this.#restoreAudio?.();
		this.#restoreAudio = undefined;
	};

	#followTrack(stream: MediaStream): void {
		const track = stream.getAudioTracks()[0];
		if (!track || track.readyState !== "live" || track.muted || !track.enabled) this.#releaseDuplex();
		track?.addEventListener("ended", this.#releaseDuplex);
		track?.addEventListener("mute", this.#trackMuted);
	}

	#unfollowTrack(): void {
		const track = this.#micStream?.getAudioTracks()[0];
		track?.removeEventListener("ended", this.#releaseDuplex);
		track?.removeEventListener("mute", this.#trackMuted);
	}

	#cancelReturn() {
		this.#activation.cancel();
		if (this.#joining) {
			this.#disconnectInput();
			this.#update();
		}
	}

	readonly #device = (muted: boolean) => {
		if (this.#signal.aborted) return;
		this.#cancelReturn();
		if (muted) {
			if (!this.#muted || this.#deviceMuted) {
				this.#setMuted(true, true);
			}
			return;
		}
		const track = this.#micStream?.getAudioTracks()[0];
		if (!this.#deviceMuted || !track || !this.#ready()) return;
		this.#activation.pair(track, (valid) => {
			if (!this.#ready() || !this.#deviceMuted || track !== this.#micStream?.getAudioTracks()[0])
				return this.#activation.cancel();
			this.#connectInput(() => valid() && track === this.#micStream?.getAudioTracks()[0]);
		});
	};

	#ready() {
		return !this.#signal.aborted && this.#micAudioContext?.state === "running" && this.#client.online();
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

	#connectInput(authorized?: () => boolean) {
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
			processor.onaudioprocess = (event) => {
				if (processor !== this.#micProcessor || this.#signal.aborted) return;
				if (authorized) {
					if (
						(this.#retained && !this.#retained.valid()) ||
						!this.#ready() ||
						!authorized() ||
						!available(this.#micStream?.getAudioTracks()[0])
					) {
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
					this.#update();
				}
				if (this.#muted || processor !== this.#micProcessor || !available(this.#micStream?.getAudioTracks()[0]))
					return;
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

	get muted(): boolean {
		return this.#muted;
	}

	#setMuted(muted: boolean, headset: boolean) {
		if (muted) {
			this.#activation.cancel();
			this.#deviceMuted = headset;
			this.#disconnectInput();
			this.#endRetention();
			const track = this.#micStream?.getAudioTracks()[0];
			if (headset && track && this.#restoreAudio && this.#ready())
				this.#retained = keepDuplex(this.#restoreAudio, track, this.#releaseDuplex);
			if (!this.#retained) this.#releaseDuplex();
			if (this.#muted) {
				this.#update();
				return;
			}
			this.#muted = true;
			this.#log("microphone muted");
			this.#client.emit({ type: "muted" });
			this.#update();
			return;
		}
		if (!this.#muted) return;
		const track = this.#micStream?.getAudioTracks()[0];
		if (!available(track)) return;
		if (!document.hidden && this.#micAudioContext?.state === "suspended") {
			this.#unblock();
			return;
		}
		if (!this.#ready()) return;
		if (!document.hidden && !this.#restoreAudio) this.#restoreAudio = requestDuplex();
		this.#activation.cancel();
		this.#connectInput(() => track === this.#micStream?.getAudioTracks()[0]);
	}

	async start(client: DuplexClient, duplex: boolean, muted = false) {
		this.#muted = muted;
		this.#signal.throwIfAborted();
		this.#client = client;
		if (duplex && !document.hidden) this.#restoreAudio = requestDuplex();
		// pibot's startRecognition, with the echo canceller; headphones turn it off right after (`#followOutput`).
		const micStream = await this.#openMicrophone(true);
		if (this.#signal.aborted) {
			for (const track of micStream.getTracks()) track.stop();
			return;
		}
		this.#micStream = micStream;
		this.#followTrack(micStream);
		this.#unobserve = observeMicrophone(this.#device);
		const micAudioContext = new AudioContext();
		this.#micAudioContext = micAudioContext;
		if (!this.#muted) this.#connectInput();
		if (this.#signal.aborted) return;
		// The playback context only now, after the microphone opened, as p2 does: made before it, Android's and iOS's
		// echo cancellation leave the agent's speech in the microphone (the output opens outside the call's audio
		// mode). Still within the tap's activation where the permission was given before: unlocked now; else the
		// audio waits for the next tap (`audioBlocked`).
		this.#playback.unlock();
		this.#log(`local STT started: browserRate=${micAudioContext.sampleRate} ${this.#describe(micAudioContext)}`);
		// A suspended microphone context stops the microphone (its processor no longer runs).
		micAudioContext.onstatechange = () => {
			this.#log(`mic context ${this.#describe(micAudioContext)}`);
			if (!isRunning(micAudioContext)) {
				if (this.#retained) this.#releaseDuplex();
				else this.#cancelReturn();
			}
			this.#checkContext(micAudioContext);
		};
		// Where the sound goes (labels are readable once the microphone is allowed), now and on every change.
		void this.#logDevices();
		this.#followOutput();
		navigator.mediaDevices.addEventListener("devicechange", this.#onDevices);
	}

	#unblock(): void {
		this.#log("unblock tapped");
		const mic = this.#micAudioContext;
		const canResume =
			!this.#muted ||
			(!document.hidden && mic?.state === "suspended" && available(this.#micStream?.getAudioTracks()[0]));
		for (const context of [this.#playback.existingContext, canResume ? mic : undefined])
			void context
				?.resume()
				.catch(() => {})
				.then(() => this.#checkContext(context));
	}

	#release(): void {
		this.#unfollowTrack();
		this.#releaseDuplex();
		this.#activation.cancel();
		this.#unobserve?.();
		this.#unobserve = undefined;
		this.#playback.close();
		this.#disconnectInput();
		for (const track of this.#micStream?.getTracks() ?? []) track.stop();
		this.#micStream = undefined;
		if (this.#micAudioContext) this.#micAudioContext.onstatechange = null;
		void this.#micAudioContext?.close().catch(() => {});
		this.#micAudioContext = undefined;
		navigator.mediaDevices?.removeEventListener("devicechange", this.#onDevices);
	}

	/** A context that does not run is resumed if it can be; else the audio counts as blocked. */
	#checkContext(context: AudioContext | undefined): void {
		if (!context || this.#signal.aborted) return;
		if (isRunning(context)) {
			const playback = this.#playback.existingContext;
			if (this.#micAudioContext && !isRunning(this.#micAudioContext)) return;
			if (playback && !isRunning(playback)) return;
			this.#client.emit({ type: "ready" });
			return;
		}
		if (context === this.#micAudioContext && this.#muted) return;
		void this.#resume(context).then((running) => {
			if (!running && !this.#signal.aborted) this.#blockAudio();
		});
	}

	/** Whether `context` runs, resuming it if it can (without a gesture `resume()` may stay pending). */
	async #resume(context: AudioContext): Promise<boolean> {
		if (isRunning(context)) return true;
		const started = performance.now();
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			context.resume().catch(() => {}),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, RESUME_WAIT_MS);
			}),
		]);
		clearTimeout(timer);
		this.#log(`resume: ${context.state} after ${Math.round(performance.now() - started)} ms`);
		return isRunning(context);
	}

	#blockAudio() {
		this.#client.emit({ type: "blocked" });
	}

	/** The microphone with pibot's constraints and the echo canceller as given; its settings go to the log. */
	async #openMicrophone(echoCancellation: boolean): Promise<MediaStream> {
		const constraints = micAudioConstraints(echoCancellation);
		const stream = await navigator.mediaDevices.getUserMedia({ audio: constraints, video: false });
		const [audioTrack] = stream.getAudioTracks();
		await audioTrack?.applyConstraints(constraints).catch((error: unknown) => {
			this.#log(`mic constraint apply failed: ${messageOf(error)}`);
		});
		const settings = audioTrack?.getSettings();
		if (settings) this.#log(`mic settings: ${JSON.stringify(settings)}`);
		return stream;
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
			!this.#signal.aborted &&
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
			this.#log(
				`output ${wanted ? "is a speaker" : "is headphones"}: microphone echo cancellation ${wanted ? "on" : "off"}`,
			);
			let stream: MediaStream;
			try {
				stream = await this.#openMicrophone(wanted);
			} catch (error) {
				this.#log(`microphone reopen failed: ${messageOf(error)}`);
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
			this.#echoCancellation = wanted;
		});
	}

	/** The audio devices by label (never their IDs), and the output the playback context uses where the browser says. */
	async #logDevices(): Promise<void> {
		try {
			const devices = await navigator.mediaDevices.enumerateDevices();
			const labels = (kind: MediaDeviceKind) =>
				devices
					.filter((device) => device.kind === kind)
					.map((device) => device.label || "(no label)")
					.join(" | ") || "none listed";
			const context = this.#playback.existingContext as (AudioContext & { sinkId?: unknown }) | undefined;
			const sink = !context
				? "no playback context yet"
				: !("sinkId" in context)
					? "sinkId not exposed"
					: context.sinkId === ""
						? "sinkId default"
						: typeof context.sinkId === "string"
							? "sinkId chosen device"
							: "sinkId none";
			this.#log(`devices: outputs ${labels("audiooutput")}; inputs ${labels("audioinput")}; ${sink}`);
		} catch (error) {
			this.#log(`devices unknown: ${messageOf(error)}`);
		}
	}

	#describe(context: AudioContext): string {
		const latency = (seconds: number | undefined) => (seconds === undefined ? "?" : Math.round(seconds * 1000));
		return `${context.state} ${context.sampleRate} Hz, latency ${latency(context.baseLatency)}+${latency(context.outputLatency)} ms`;
	}
}
