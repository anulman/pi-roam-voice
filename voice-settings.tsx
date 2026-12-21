// The Voice section of the person's own settings (`?modal=pi.chrome.me/voice`): how voice mode sounds and listens to
// them, in every conversation and on every browser (preferences): the voice (the speech service's engines and their
// voices, a sheet; a tap picks one and plays it), the language it speaks where the engine has several, the speed, and
// the pause before what they said is sent. A pick is saved at once; the speed and the language play the voice again.

import { Stack, Text } from "@earendil-works/elanor-react";
import {
	CheckIcon,
	ChoiceRow,
	ErrorLine,
	PickRow,
	RowHeading,
	RowList,
	SheetFrame,
	useAction,
	useHeld,
	useMessages,
	useSheet,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import { engineLabel, languagesOf, PAUSES, resolved, resolveVoice, SPEEDS } from "./choice.ts";
import { PausePreference, type VoiceChoice, VoicePreference, VoiceService, type Voices } from "./contract.ts";
import { messages } from "./messages.ts";
import { playSample, stopSample } from "./page-fetch.ts";

/** What the section reads of the speech service. */
const SERVICE_READ = ["configured", "voices", "failure"] as const;

/** The service's one object. */
const NO_PARAMS = {};

/** The voices sheet. */
const VOICES = "badlogic.voice.voices";

/** The Voice section: the speech service's state, then the person's choices. */
export function VoiceSection() {
	const { t } = useMessages(messages);
	const service = useHeld(VoiceService, NO_PARAMS, SERVICE_READ);
	if (service.kind === "loading") return null;
	if (service.kind !== "ready") return <ErrorLine text={service.kind === "failed" ? service.error : service.why} />;
	const { configured, voices, failure } = service.held.data;
	return (
		<Stack data-voice-section="" gap="medium">
			<Text>{t("sectionHint")}</Text>
			{!configured ? <Text data-voice-unconfigured="">{t("notConfigured")}</Text> : null}
			{failure === null ? null : <ErrorLine text={t("unreachable", failure)} />}
			<Choices voices={voices} />
			<Text>{t("howTo")}</Text>
		</Stack>
	);
}

/** The person's choices against `voices` (null: unknown; the rows show what is stored). */
function Choices({ voices }: { readonly voices: Voices | null }) {
	const { t } = useMessages(messages);
	const sheet = useSheet();
	const [choice, setChoice] = usePreference(VoicePreference);
	const [pause, setPause] = usePreference(PausePreference);
	const action = useAction();
	const { engine, voice, language, speed } = resolveVoice(voices, choice);
	const languages = languagesOf(engine);
	const voiceName = engine?.voices.find((option) => option.id === voice)?.name;
	/** Saves `next` (the service's default: null) and plays it when asked. */
	const save = (next: VoiceChoice | null, play: boolean) => {
		void action.overlap((ctx) => setChoice(next, ctx));
		if (play) playSample(resolved(voices, next));
	};
	/** The current choice with `change`, as stored. */
	const changed = (change: Partial<VoiceChoice>): VoiceChoice => {
		const now = resolved(voices, choice);
		const merged = { ...now, ...change };
		return {
			engine: merged.engine,
			voice: merged.voice,
			speed: merged.speed,
			...(merged.language === undefined ? {} : { language: merged.language }),
		};
	};
	return (
		<>
			<RowList data={{ "data-voice-choices": "" }}>
				<ValueRow
					data={{ "data-voice-voice": voice }}
					label={t("voice")}
					onChoose={voices === null ? undefined : () => sheet.open(VOICES)}
					value={
						engine === undefined || voiceName === undefined
							? choice === null
								? t("serviceDefault")
								: choice.voice
							: `${engineLabel(engine)} · ${voiceName}`
					}
				/>
				{languages.length > 1 && language !== undefined ? (
					<PickRow
						data={{ "data-voice-language": language }}
						label={t("language")}
						onPick={(next) => save(changed({ language: next }), true)}
						options={languages.map((option) => ({ value: option.id, label: option.name }))}
						value={language}
					/>
				) : null}
				<PickRow
					data={{ "data-voice-speed": String(speed) }}
					label={t("speed")}
					onPick={voices === null ? undefined : (next) => save(changed({ speed: Number(next) }), true)}
					options={speedOptions(speed).map((value) => ({
						value: String(value),
						label: t("times", String(value)),
					}))}
					value={String(speed)}
				/>
				<PickRow
					data={{ "data-voice-pause": String(pause) }}
					description={t("pauseHint")}
					label={t("pause")}
					onPick={(next) => void action.overlap((ctx) => setPause(Number(next), ctx))}
					options={pauseOptions(pause).map((value) => ({
						value: String(value),
						label: t("seconds", value.toFixed(1)),
					}))}
					value={String(pause)}
				/>
			</RowList>
			<ErrorLine text={action.error} />
			{voices !== null && sheet.isOpen(VOICES) ? (
				<SheetFrame
					onClose={() => {
						stopSample();
						sheet.close();
					}}
					title={t("voice")}
				>
					<Text>{t("tapToHear")}</Text>
					<RowList>
						<ChoiceRow
							current={choice === null}
							data={{ "data-voice-row": "" }}
							end={choice === null ? <CheckIcon /> : null}
							Icon={undefined}
							name={t("serviceDefault")}
							onChoose={() => save(null, true)}
						/>
					</RowList>
					{voices.engines.map((option) => (
						<div key={option.id}>
							<RowHeading>{option.name}</RowHeading>
							<RowList>
								{option.voices.map((each) => {
									const chosen = choice !== null && option.id === engine?.id && each.id === voice;
									return (
										<ChoiceRow
											current={chosen}
											data={{ "data-voice-row": each.id }}
											end={chosen ? <CheckIcon /> : null}
											Icon={undefined}
											key={each.id}
											name={each.name}
											onChoose={() => save(changed({ engine: option.id, voice: each.id }), true)}
										/>
									);
								})}
							</RowList>
						</div>
					))}
				</SheetFrame>
			) : null}
		</>
	);
}

/** The speeds offered, with the stored one among them. */
function speedOptions(speed: number): number[] {
	return [...new Set([...SPEEDS, speed])].sort((a, b) => a - b);
}

/** The pauses offered, with the stored one among them. */
function pauseOptions(pause: number): number[] {
	return [...new Set([...PAUSES, pause])].sort((a, b) => a - b);
}
