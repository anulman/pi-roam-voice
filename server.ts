// Voice mode on the server: the store, the Speech service kind (seeded in Global) and what people see of it, the voice
// room's bridge to the speech service, the routes (samples, the page's voice log, the token drop), and the preferences
// (the person's voice and pause).

import { defineFacet } from "@earendil-works/pi-roam/v1";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import { serveBridge } from "./bridge.ts";
import { PausePreference, VoicePreference } from "./contract.ts";
import { serveRoutes } from "./routes.ts";
import { serveSpeech } from "./speech.ts";
import { serveStore } from "./store.ts";

export default defineFacet((host, self) => {
	serveStore(host);
	serveSpeech(host);
	serveBridge(host);
	serveRoutes(host);
	self.contribute(Preferences, [VoicePreference, PausePreference]);
});
