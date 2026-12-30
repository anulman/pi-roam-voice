import { bool, obj, Server } from "@earendil-works/pi-roam/v1";
import { voicePlugin } from "../plugin.ts";

export const outputRepository = "git-pi-roam-audio-wjc2uisaqpisp";
export const outputRevision = "cdeeb0dce24cd87672dad4729e1c41e4d177e425";
export const OutputSource = voicePlugin.remote("output-source", {
	version: 2,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: { allowed: bool(), standalone: bool() },
	methods: {},
});
