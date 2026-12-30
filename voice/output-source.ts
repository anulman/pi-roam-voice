import { bool, obj, Server } from "@earendil-works/pi-roam/v1";
import { voicePlugin } from "../plugin.ts";

export const outputRepository = "git-pi-roam-audio-wjc2uisaqpisp";
export const outputRevision = "e24628cd25b61ed2d6e7bac14b52636cfebf159e";
export const OutputSource = voicePlugin.remote("output-source", {
	version: 2,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: { allowed: bool(), standalone: bool() },
	methods: {},
});
