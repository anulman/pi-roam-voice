import { bool, obj, Server } from "@earendil-works/pi-roam/v1";
import { voicePlugin } from "../plugin.ts";

export const outputRepository = "git-pi-roam-audio-wjc2uisaqpisp";
export const outputRevision = "cf3a843e903af728cab7511fabcc28fe81461826";
export const OutputSource = voicePlugin.remote("output-source", {
	version: 2,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: { allowed: bool(), standalone: bool() },
	methods: {},
});
