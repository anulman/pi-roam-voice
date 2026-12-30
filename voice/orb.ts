import type { VoiceEngine } from "./engine.ts";

export function orbAction(
	engine: Pick<VoiceEngine, "running" | "outputReady" | "audioBlocked" | "reading">,
	on: boolean,
) {
	if (engine.running !== on) return "none";
	if (!on) return engine.outputReady ? "start" : "none";
	if (!engine.outputReady) return "stop";
	if (engine.audioBlocked) return "unblock";
	return engine.reading ? "interrupt" : "stop";
}
