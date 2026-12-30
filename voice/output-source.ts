import { bool, obj, Server } from "@earendil-works/pi-roam/v1";
import { voicePlugin } from "../plugin.ts";

export const outputRepository = "git-pi-roam-audio-wjc2uisaqpisp";
export const outputRevision = "0897aa8a278ec128981dfe92e733ea5be4865914";
export const OutputSource = voicePlugin.remote("output-source", {
	version: 2,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: { allowed: bool(), standalone: bool() },
	methods: {},
});
