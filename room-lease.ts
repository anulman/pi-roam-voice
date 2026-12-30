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
import { voicePlugin } from "./plugin.ts";
import { outputRepository, outputRevision } from "./voice/output-source.ts";

const route = [
	[outputRepository, "audio", "anulman.audio"],
	["git-pi-roam-voice-qh6hfixjg3hei", "voice", "badlogic.voice"],
	["git-pi-roam-music-ore2i5pzsdzxv", "music", "anulman.music"],
] as const;
export function deployment(list: SourcesListing, switches: SwitchProjection, owed: OwedState) {
	if (list.kind !== "ready") return "";
	const identity = [];
	for (const [repository, name, plugin] of route) {
		const sources = list.sources.filter((row) => row.repository === repository);
		const source = sources[0];
		const git = source?.running;
		const rows = switches.filter((row) => row.plugin === plugin);
		if (
			sources.length !== 1 ||
			!source.admitted ||
			!source.pinned ||
			source.shadows.length ||
			source.pending ||
			source.case !== "current" ||
			source.state.kind !== "ready" ||
			git?.kind !== "git" ||
			git.ref.kind !== "commit" ||
			git.url !== `https://github.com/anulman/pi-roam-${name}` ||
			source.source !== `git:${git.url.slice(8)}` ||
			!/^[a-f0-9]{40}$/.test(git.commit) ||
			(name === "audio" && git.commit !== outputRevision) ||
			rows.length !== 1 ||
			switchedOff(rows[0].switch) ||
			owed.plugins[plugin] ||
			owed.repositories.some((row) => row.repository === repository)
		)
			return "";
		identity.push([git.commit, source.revision, source.generation, source.layer]);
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
