// Voice mode on the page: the microphone beside Send in every session's composer and its line under the composer, the
// Voice section of the person's own settings, the Speech service's look and Settings part, and the texts.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CloudIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { preferenceSection } from "@earendil-works/pi-roam/v1/web/preferences";
import { composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
import { SpeechKind } from "./contract.ts";
import { MicIcon } from "./icons.tsx";
import { messages } from "./messages.ts";
import { voicePlugin } from "./plugin.ts";
import { SETTINGS_READ, SpeechSettings } from "./speech-settings.tsx";
import { VoiceButton, VoiceStatus } from "./voice-button.tsx";
import { VoiceSection } from "./voice-settings.tsx";

export default defineFacet((_host, self) => {
	composerPart(self, { slot: "controls", part: voicePlugin.id("mic"), component: VoiceButton });
	composerPart(self, { slot: "below", part: voicePlugin.id("status"), component: VoiceStatus });
	preferenceSection(self, {
		name: "voice",
		title: messages.message("section"),
		icon: MicIcon,
		component: VoiceSection,
	});
	thingPage(self, SpeechKind, {
		title: messages.message("speech"),
		icon: CloudIcon,
		views: [],
		// Configuration, not content: it shapes how voice mode works everywhere below Global (Settings lists it with
		// the configuration, shared through its place).
		configuration: true,
		settings: { component: SpeechSettings, read: SETTINGS_READ },
	});
	self.contribute(Translations, messages.translations);
});
