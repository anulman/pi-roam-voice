import { bool, obj, Server } from "@earendil-works/pi-roam/v1";
import { voicePlugin } from "../plugin.ts";

export const outputRepository = "git-pi-roam-audio-wjc2uisaqpisp";
export const outputRevision = "55431ea7d3670d57dda7e7e39e5e1154937383f0";
export const OutputSource = voicePlugin.remote("output-source", {
	version: 2,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: { allowed: bool(), standalone: bool() },
	methods: {},
});
