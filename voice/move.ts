import type { VoiceEngine } from "./engine.ts";

type Source = Pick<VoiceEngine, "running" | "devicePhase" | "outputReady" | "muted" | "stop">;
type Target = {
	views: number;
	send?: boolean;
	ready?: boolean;
	engine?: Pick<VoiceEngine, "devicePhase" | "outputReady">;
};

export function canMove(source: Source, target: Target | undefined) {
	return (
		source.running &&
		source.devicePhase === "active" &&
		source.outputReady &&
		!!target?.views &&
		target.ready === true &&
		target.send === true &&
		target.engine?.devicePhase === "stopped" &&
		target.engine.outputReady
	);
}

export function moveVoice(source: Source, target: Target, begin: (muted: boolean) => void) {
	if (!canMove(source, target)) return;
	const muted = source.muted;
	source.stop("other");
	begin(muted);
}
