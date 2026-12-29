import { bool, obj, Server } from "@earendil-works/pi-roam/v1";
import { voicePlugin } from "../plugin.ts";

export const outputRepository = "git-pi-roam-audio-wjc2uisaqpisp";
export const outputRevision = "8e0335e7c1cbd3dde157e9585270e9dc2e122128";
export const OutputSource = voicePlugin.remote("output-source", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: { allowed: bool() },
	methods: {},
});
