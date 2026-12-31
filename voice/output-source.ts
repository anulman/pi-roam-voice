import { bool, obj, Server, str } from "@earendil-works/pi-roam/v1";
import { voicePlugin } from "../plugin.ts";

export const outputRepository = "git-pi-roam-audio-wjc2uisaqpisp";
export const outputRevision = "f4e9bac7f928b3923b041078f13ee6dd0be7b796";
export const OutputSource = voicePlugin.remote("output-source", {
	version: 3,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: { repository: str({ max: 128 }), standalone: bool() },
	methods: {},
});

export const npmAudio = "npm-pi-roam-audio-sogc5c67vr76d";
export function isAudio(id: string) {
	return id === npmAudio || id === outputRepository;
}
