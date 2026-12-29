import { bool, obj, Server } from "@earendil-works/pi-roam/v1";
import { voicePlugin } from "../plugin.ts";

export const outputRepository = "git-pi-roam-audio-wjc2uisaqpisp";
export const outputRevision = "95850259a99c7781d462e7d17396674d2409aa19";
export const OutputSource = voicePlugin.remote("output-source", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: { allowed: bool() },
	methods: {},
});
