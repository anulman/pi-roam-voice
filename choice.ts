// A person's voice against the speech service's offer (p2's `choice.ts`): which engine, voice and language a choice
// means when the service no longer offers part of it (its defaults fill in), and how the Voice section lists them.

import type { TtsEngine, VoiceChoice, Voices } from "./contract.ts";

/** The speed a person who chose no voice hears (Supertonic's default). */
export const DEFAULT_SPEED = 1.05;

/** The speeds offered. */
export const SPEEDS = [0.8, 0.9, 1, 1.05, 1.1, 1.2, 1.3, 1.5] as const;

/** The pauses offered (seconds). */
export const PAUSES = [0.5, 0.6, 0.7, 0.8, 1, 1.2, 1.5, 2] as const;

/** What the engine and the sample route are given: valid ids, the speed, the language if the engine has several. */
export type ResolvedVoice = { engine: string; voice: string; speed: number; language?: string };

/**
 * The engine, voice and language in use: the chosen ones while the service offers them, else its default (an engine
 * kept, but a voice or language it does not have, falls back to that engine's default or first; an engine with one
 * language, Pocket's English, resets the language).
 */
export function resolveVoice(
	voices: Voices | null | undefined,
	choice: VoiceChoice | null,
): { engine: TtsEngine | undefined; voice: string; language: string | undefined; speed: number } {
	const speed = choice?.speed ?? DEFAULT_SPEED;
	if (voices === null || voices === undefined)
		return { engine: undefined, voice: choice?.voice ?? "", language: choice?.language, speed };
	const engine =
		voices.engines.find((candidate) => candidate.id === choice?.engine) ??
		voices.engines.find((candidate) => candidate.id === voices.default.engine) ??
		voices.engines[0];
	const has = (id: string | undefined) =>
		id !== undefined && (engine?.voices.some((voice) => voice.id === id) ?? false);
	const voice = has(choice?.voice)
		? (choice?.voice ?? "")
		: engine?.id === voices.default.engine && has(voices.default.voice)
			? voices.default.voice
			: (engine?.voices[0]?.id ?? "");
	const speaks = (id: string | undefined) =>
		id !== undefined && (engine?.languages.some((option) => option.id === id) ?? false);
	const language = speaks(choice?.language)
		? choice?.language
		: engine?.id === voices.default.engine && speaks(voices.default.language)
			? voices.default.language
			: engine?.defaultLanguage;
	return { engine, voice, language, speed };
}

/** What a choice means against the service: valid ids for the engine, the room's config and a sample. */
export function resolved(voices: Voices | null | undefined, choice: VoiceChoice | null): ResolvedVoice {
	const { engine, voice, language, speed } = resolveVoice(voices, choice);
	return {
		engine: engine?.id ?? choice?.engine ?? "",
		voice,
		speed,
		...(language === undefined ? {} : { language }),
	};
}

/** An engine's languages for the picker: English and Deutsch first, then the service's order. */
export function languagesOf(engine: TtsEngine | undefined): { id: string; name: string }[] {
	const all = engine?.languages ?? [];
	const first = ["en", "de"].flatMap((id) => all.filter((option) => option.id === id));
	return [...first, ...all.filter((option) => !first.includes(option))];
}

/** An engine's short name: its id capitalized ("Pocket"); the service's full name ("Pocket TTS (Kyutai)") is its title. */
export const engineLabel = (engine: TtsEngine): string => engine.id.charAt(0).toUpperCase() + engine.id.slice(1);
