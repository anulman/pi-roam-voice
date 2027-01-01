import {
	CallerKey,
	type FacetHost,
	type PiRoamPrincipal,
	SessionId,
	str,
	switchedOff,
} from "@earendil-works/pi-roam/v1";
import {
	type OwedState,
	ServerRuntime,
	SessionAccess,
	type SourcesListing,
	type SwitchProjection,
} from "@earendil-works/pi-roam/v1/server";
import { audioSource } from "./output-source.ts";
import { voicePlugin } from "./plugin.ts";
import { isAudio } from "./voice/output-source.ts";

const gitMusic = "git-pi-roam-music-ore2i5pzsdzxv",
	npmMusic = "npm-pi-roam-music-k4x25bzmidzeh",
	voice = "git-pi-roam-voice-qh6hfixjg3hei";
export function deployment(list: SourcesListing, switches: SwitchProjection, owed: OwedState) {
	if (list.kind !== "ready") return "";
	const audio = audioSource(list);
	if (!audio) return "";
	const identity = [];
	for (const [name, plugin, ids] of [
		["audio", "anulman.audio", [audio.repository]],
		["music", "anulman.music", [gitMusic, npmMusic]],
		["voice", "badlogic.voice", [voice]],
	] as const) {
		const sources = list.sources.filter((row) => ids.some((id) => id === row.repository));
		const source = sources[0],
			artifact = source?.running;
		const rows = switches.filter((row) => row.plugin === plugin);
		if (
			name === "music" &&
			!sources.length &&
			!rows.length &&
			!owed.plugins[plugin] &&
			!owed.repositories.some((row) => ids.some((id) => id === row.repository))
		)
			continue;
		if (
			sources.length !== 1 ||
			!source?.admitted ||
			source.shadows.length ||
			source.pending !== null ||
			source.wanted !== null ||
			source.case !== "current" ||
			source.state.kind !== "ready" ||
			!artifact ||
			rows.length !== 1 ||
			!rows[0] ||
			switchedOff(rows[0].switch) ||
			owed.plugins[plugin] ||
			owed.repositories.some((row) =>
				name === "audio" ? isAudio(row.repository) : ids.some((id) => row.repository === id),
			)
		)
			return "";
		if (source.repository === npmMusic) {
			if (artifact.kind !== "npm" || artifact.name !== "pi-roam-music" || source.source !== "npm:pi-roam-music")
				return "";
			const patch = /^0\.18\.(0|[1-9]\d*)$/.exec(artifact.version);
			if (!patch || !Number.isSafeInteger(Number(patch[1]))) return "";
		} else if (
			name !== "audio" &&
			(!source.pinned ||
				artifact.kind !== "git" ||
				artifact.ref.kind !== "commit" ||
				artifact.url !== `https://github.com/anulman/pi-roam-${name}` ||
				source.source !== `git:${artifact.url.slice(8)}` ||
				!/^[a-f0-9]{40}$/.test(artifact.commit))
		)
			return "";
		identity.push([source.repository, artifact, source.revision, source.generation, source.layer]);
	}
	return JSON.stringify(identity);
}
export const RoomLease = voicePlugin.local("room-lease", {
	version: 1,
	params: { session: SessionId, caller: CallerKey },
	members: { guard: str() },
});
export function roomEpoch() {
	let previous = "",
		key = "";
	return (route: string, answer: { agentThing: string; ticks: readonly string[] } | null) => {
		const current = route && answer?.ticks.includes("send") ? JSON.stringify([route, answer.agentThing]) : "";
		if (previous !== current) {
			previous = current;
			key = current ? crypto.randomUUID() : "";
		}
		return key;
	};
}
export function serveRoomLease(host: FacetHost<PiRoamPrincipal>) {
	host.serve(RoomLease, ({ session, caller }, self) => {
		const runtime = self.registry(ServerRuntime);
		const sources = self.follow((o, c) => runtime.value.plugins.sources.listed(o, c));
		const switches = self.follow((o, c) => runtime.value.plugins.projection(o, c));
		const owed = self.follow((o, c) => runtime.value.plugins.owed(o, c));
		const matched = self.derive([sources, switches, owed], ([list, rows, changes]) =>
			deployment(list, rows, changes),
		);
		const epoch = roomEpoch();
		const access = self.get(SessionAccess, { session, callerKey: caller }).answer;
		return {
			guard: self.derive([matched, access], ([route, answer]) => epoch(route, answer)),
		};
	});
}
