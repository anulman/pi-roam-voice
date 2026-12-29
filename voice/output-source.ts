import { bool, obj, Server } from "@earendil-works/pi-roam/v1";
import { voicePlugin } from "../plugin.ts";

export const outputRepository = "git-pi-roam-audio-wjc2uisaqpisp";
export const outputRevision = "1644eedb7ee195ac21fc019a2e28e95ba5581f35";
export const OutputSource = voicePlugin.remote("output-source", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: { allowed: bool() },
	methods: {},
});
