// The Speech service's Settings part (its thing in Global, Settings → What is here): the address, whether the token is
// set with a field for a new one (masked, saved on Enter or leaving it, cleared once stored: the token goes to the
// server once and is kept in Secrets), and whether the service answers, with its engines and voices. Admins of Global
// change it (Manage); everyone else reads the address and whether it is set.

import { RowList, type ThingSettingsProps, useHeld, useMessages, ValueRow } from "@earendil-works/pi-roam/v1/web";
import { AutosaveRow } from "./autosave-row.tsx";
import { type SpeechKind, VoiceService } from "./contract.ts";
import { messages } from "./messages.ts";

/** An address the service is reached at. */
const ADDRESS = /^https?:\/\/[^\s/]+(\/\S*)?$/;

/** An address as stored: trimmed, no trailing slash. */
const normalizeAddress = (text: string) => text.trim().replace(/\/+$/, "");

/** What the Settings part reads: the address and whether a token is set (Read gives both). */
export const SETTINGS_READ = ["url", "tokenSet"] as const;

/** What the part reads of the service: its voices and why it doesn't answer. */
const SERVICE_READ = ["voices", "failure"] as const;

/** The service's one object. */
const NO_PARAMS = {};

/** The Settings part: the address and a new token, each saving itself; whether a token is set; the voices. */
export function SpeechSettings({ held, readOnly }: ThingSettingsProps<typeof SpeechKind, typeof SETTINGS_READ>) {
	const { t } = useMessages(messages);
	const manage = readOnly ? undefined : held.can.manage;
	const { url, tokenSet } = held.data;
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
			<ValueRow
				data={{ "data-speech-voices": count ?? "" }}
				label={t("voices")}
				value={count ?? (data?.failure ? t("unreachable", data.failure) : "…")}
			/>
		</RowList>
	);
}
