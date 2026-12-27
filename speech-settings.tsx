// The Speech service's Settings part (its thing in Global, Settings → What is here): where it runs (on this machine, how
// far its download is and why it failed; or at an address), and for an address the address, whether the token is set
// with a field for a new one (masked, saved on Enter or leaving it, cleared once stored: the token goes to the
// server once and is kept in Secrets), and whether the service answers, with its engines and voices. Admins of Global
// change it (Manage); everyone else reads the address and whether it is set.

import { Link } from "@earendil-works/elanor-react";
import {
	ErrorLine,
	PickRow,
	RowList,
	RowNote,
	type ThingSettingsProps,
	useAction,
	useHeld,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { AutosaveRow } from "./autosave-row.tsx";
import { type OwnProgress, type SpeechKind, VoiceService } from "./contract.ts";
import { messages } from "./messages.ts";

/** An address the service is reached at. */
const ADDRESS = /^https?:\/\/[^\s/]+(\/\S*)?$/;

/** An address as stored: trimmed, no trailing slash. */
const normalizeAddress = (text: string) => text.trim().replace(/\/+$/, "");

/** What the Settings part reads (Read gives it all). */
export const SETTINGS_READ = ["url", "tokenSet", "own", "ownProgress"] as const;

/** What the part reads of the service: its voices and why it doesn't answer. */
const SERVICE_READ = ["voices", "failure"] as const;

/** The voices' licence, of the very files the server here downloads. */
const VOICES_LICENCE =
	"https://huggingface.co/Supertone/supertonic-3/blob/3cadd1ee6394adea1bd021217a0e650ede09a323/LICENSE";

/** The recognizer, whose licence asks for its name and maker. */
const RECOGNIZER = "https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3";

/** The service's one object. */
const NO_PARAMS = {};

/** The Settings part: the address and a new token, each saving itself; whether a token is set; the voices. */
export function SpeechSettings({ held, readOnly }: ThingSettingsProps<typeof SpeechKind, typeof SETTINGS_READ>) {
	const { t } = useMessages(messages);
	const manage = readOnly ? undefined : held.can.manage;
	const { own, ownProgress } = held.data;
	const ownState = useOwnState(ownProgress);
	const action = useAction(manage);
	const service = useHeld(VoiceService, NO_PARAMS, SERVICE_READ);
	const data = service.kind === "ready" ? service.held.data : undefined;
	const voices = data?.voices;
	const count =
		voices === undefined || voices === null
			? undefined
			: t(
					"voicesCount",
					voices.engines.length,
					voices.engines.reduce((sum, engine) => sum + engine.voices.length, 0),
				);
	return (
		<RowList data={{ "data-speech-settings": "" }}>
			{ownProgress.supported || own ? (
				<PickRow
					data={{ "data-speech-where": own ? "here" : "address" }}
					description={t("whereHint")}
					label={t("where")}
					onPick={manage && ((next) => void action.overlap((ctx) => manage.setOwn({ own: next === "here" }, ctx)))}
					options={[
						{ value: "here", label: t("whereHere") },
						{ value: "address", label: t("whereAddress") },
					]}
					value={own ? "here" : "address"}
				/>
			) : null}
			<ErrorLine text={action.error} />
			{own ? (
				<ValueRow
					data={{ "data-speech-own": ownProgress.phase }}
					description={ownProgress.problem ?? undefined}
					label={t("ownState")}
					value={ownState}
				/>
			) : (
				<Address held={held} readOnly={readOnly} />
			)}
			<ValueRow
				data={{ "data-speech-voices": count ?? "" }}
				label={t("voices")}
				value={count ?? (data?.failure ? t("unreachable", data.failure) : "…")}
			/>
			{ownProgress.supported || own ? (
				<RowNote data={{ "data-speech-licences": "" }}>
					{t("licenceTerms")}{" "}
					<Link href={VOICES_LICENCE} rel="noopener noreferrer" target="_blank">
						{t("licenceVoices")}
					</Link>
					{" · "}
					<Link href={RECOGNIZER} rel="noopener noreferrer" target="_blank">
						{t("licenceRecognizer")}
					</Link>
				</RowNote>
			) : null}
		</RowList>
	);
}

/** What the server here is doing, in a word or two. */
function useOwnState(progress: OwnProgress): string {
	const { t } = useMessages(messages);
	switch (progress.phase) {
		case "downloading": {
			const gigabytes = (bytes: number) => (bytes / 1e9).toFixed(1);
			const percent = progress.total === 0 ? 0 : Math.floor((progress.done / progress.total) * 100);
			return t("ownDownloading", percent, gigabytes(progress.total));
		}
		case "ready":
			return t("ownReady");
		case "failed":
			return t("ownFailed");
		default:
			return t("ownStarting");
	}
}

/** An address of a speech service elsewhere, and its token. */
function Address({
	held,
	readOnly,
}: Pick<ThingSettingsProps<typeof SpeechKind, typeof SETTINGS_READ>, "held" | "readOnly">) {
	const { t } = useMessages(messages);
	const manage = readOnly ? undefined : held.can.manage;
	const { url, tokenSet } = held.data;
	return (
		<>
			<AutosaveRow
				check={(text) => (ADDRESS.test(text) ? undefined : t("addressInvalid"))}
				data={{ "data-speech-address": "" }}
				description={t("addressHint")}
				label={t("address")}
				normalize={normalizeAddress}
				of={manage}
				save={manage && ((next, ctx) => manage.setUrl({ url: next }, ctx))}
				value={url}
			/>
			<ValueRow
				data={{ "data-speech-token": String(tokenSet) }}
				description={t("tokenHint")}
				label={t("token")}
				value={tokenSet ? t("tokenSet") : t("tokenUnset")}
			/>
			{manage === undefined ? null : (
				<AutosaveRow
					data={{ "data-speech-new-token": "" }}
					label={tokenSet ? t("replaceToken") : t("newToken")}
					of={manage}
					save={(token, ctx) => manage.setToken({ token }, ctx)}
					secret
					value=""
				/>
			)}
		</>
	);
}
