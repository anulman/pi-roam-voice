export type VoiceSystem = {
	capture(constraints: MediaTrackConstraints): Promise<MediaStream>;
	context(): AudioContext;
	destination(context: AudioContext): AudioNode;
	resume(context: AudioContext): Promise<void>;
	close(context: AudioContext): void;
	begin(): void;
	attach(context: AudioContext, mutedPlayback?: () => AbortSignal | undefined): void;
	attached(): AbortSignal | undefined;
	beforeResume(explicit: boolean): boolean;
};
export const standalone: VoiceSystem = {
	capture: (audio) => navigator.mediaDevices.getUserMedia({ audio, video: false }),
	context: () => new AudioContext(),
	destination: (context) => context.destination,
	resume: (context) => context.resume(),
	close: (context) => void context.close().catch(() => {}),
	begin() {},
	attach() {},
	attached: () => undefined,
	beforeResume: () => true,
};
