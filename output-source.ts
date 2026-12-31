import { allow, constant, deny, type FacetHost, type PiRoamPrincipal, switchedOff } from "@earendil-works/pi-roam/v1";
import {
	type AppliedIdentity,
	type DiscoveryRows,
	type OwedState,
	ServerRuntime,
	type SourcesListing,
	type SwitchProjection,
} from "@earendil-works/pi-roam/v1/server";
import { isAudio, npmAudio, OutputSource, outputRevision } from "./voice/output-source.ts";

export function audioSource(list: SourcesListing) {
	if (list.kind !== "ready") return;
	const matches = list.sources.filter((row) => isAudio(row.repository));
	const row = matches[0];
	if (
		matches.length !== 1 ||
		!row?.admitted ||
		row.shadows.length ||
		row.case !== "current" ||
		row.state.kind !== "ready" ||
		row.pending !== null ||
		row.wanted !== null
	)
		return;
	const artifact = row.running;
	if (row.repository === npmAudio) {
		if (artifact?.kind !== "npm" || artifact.name !== "pi-roam-audio" || row.source !== "npm:pi-roam-audio") return;
		const patch = /^0\.10\.(0|[1-9]\d*)$/.exec(artifact.version);
		return patch && Number.isSafeInteger(Number(patch[1])) ? row : undefined;
	}
	if (
		row.pinned &&
		row.source === "git:github.com/anulman/pi-roam-audio" &&
		artifact?.kind === "git" &&
		artifact.ref.kind === "commit" &&
		artifact.url === "https://github.com/anulman/pi-roam-audio" &&
		artifact.commit === outputRevision
	)
		return row;
}
export function approvedOutput(list: SourcesListing) {
	return !!audioSource(list);
}

type Deployment = { discovery: DiscoveryRows; applied: AppliedIdentity; owed: OwedState; projection: SwitchProjection };
export function standaloneVoice(list: SourcesListing, { discovery, applied, owed, projection }: Deployment) {
	if (list.kind !== "ready" || owed.repositories.some((row) => isAudio(row.repository))) return false;
	const matches = ({ plugin }: { plugin: string }) => isAudio(plugin.split("/")[0] ?? "");
	if (Object.values(applied.kinds).some((rows) => rows.some(matches))) return false;
	const folders = discovery.plugins.filter(matches);
	if (discovery.plugins.some((row) => row.manifest?.name === "anulman.audio" && !matches(row))) return false;
	const sources = list.sources.filter((row) => isAudio(row.repository));
	if (owed.plugins["anulman.audio"]) return false;
	if (!sources.length) return !folders.length;
	if (folders.length !== 1 || folders[0]?.plugin !== sources[0]?.repository) return false;
	const source = sources[0];
	if (
		sources.length !== 1 ||
		!source?.admitted ||
		source.shadows.length ||
		source.wanted !== null ||
		source.state.kind !== "ready" ||
		source.case !== "current" ||
		source.pending !== null ||
		!folders.length
	)
		return false;
	return folders.every(({ origin, manifest, verdict }) => {
		if (
			manifest?.name !== "anulman.audio" ||
			origin !== "installed" ||
			verdict.kind !== "chosen" ||
			owed.plugins[manifest.name]
		)
			return false;
		const rows = projection.filter((row) => row.plugin === manifest.name);
		return rows.length === 1 && !!rows[0] && switchedOff(rows[0].switch);
	});
}

export function serveOutputSource(host: FacetHost<PiRoamPrincipal>) {
	host.serve(
		OutputSource,
		(_params, _principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			const sources = self.follow((observer, ctx) => runtime.value.plugins.sources.listed(observer, ctx));
			const discovery = self.follow((o, c) => runtime.value.plugins.discovery(o, c));
			const applied = self.follow((o, c) => runtime.value.plugins.applied(o, c));
			const owed = self.follow((o, c) => runtime.value.plugins.owed(o, c));
			const projection = self.follow((o, c) => runtime.value.plugins.projection(o, c));
			return {
				repository: self.derive([sources, discovery, owed, projection], ([list, found, changes, switches]) => {
					const key = audioSource(list)?.repository;
					const rows = found.plugins.filter((r) => r.manifest?.name === "anulman.audio");
					const states = switches.filter((r) => r.plugin === "anulman.audio");
					return key &&
						rows.length === 1 &&
						rows[0]?.plugin === key &&
						rows[0].verdict.kind === "chosen" &&
						states.length === 1 &&
						states[0] &&
						!switchedOff(states[0].switch) &&
						!changes.plugins["anulman.audio"] &&
						!changes.repositories.some((row) => isAudio(row.repository))
						? key
						: "";
				}),
				standalone: self.derive(
					[sources, discovery, applied, owed, projection],
					([list, discovery, applied, owed, projection]) =>
						standaloneVoice(list, { discovery, applied, owed, projection }),
				),
			};
		},
		{
			admit: (_params, principal) =>
				constant(principal.kind === "person" ? allow({}) : deny("Voice mode is for signed-in people")),
		},
	);
}
