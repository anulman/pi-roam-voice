import { allow, constant, deny, type FacetHost, type PiRoamPrincipal, switchedOff } from "@earendil-works/pi-roam/v1";
import {
	type AppliedIdentity,
	type DiscoveryRows,
	type OwedState,
	ServerRuntime,
	type SourcesListing,
	type SwitchProjection,
} from "@earendil-works/pi-roam/v1/server";
import { OutputSource, outputRepository, outputRevision } from "./voice/output-source.ts";

const url = "https://github.com/anulman/pi-roam-audio";

export function approvedOutput(list: SourcesListing): boolean {
	if (list.kind !== "ready") return false;
	const matches = list.sources.filter((row) => row.repository === outputRepository);
	const source = matches[0];
	return (
		matches.length === 1 &&
		source?.admitted === true &&
		source.pinned &&
		source.case === "current" &&
		source.state.kind === "ready" &&
		source.pending === null &&
		source.running?.kind === "git" &&
		source.running.url === url &&
		source.running.commit === outputRevision &&
		source.running.ref.kind === "commit"
	);
}

type Deployment = { discovery: DiscoveryRows; applied: AppliedIdentity; owed: OwedState; projection: SwitchProjection };
export function standaloneVoice(list: SourcesListing, { discovery, applied, owed, projection }: Deployment) {
	if (list.kind !== "ready" || owed.repositories.some((row) => row.repository === outputRepository)) return false;
	const matches = ({ plugin }: { plugin: string }) =>
		plugin === outputRepository || plugin.startsWith(`${outputRepository}/`);
	if (Object.values(applied.kinds).some((rows) => rows.some(matches))) return false;
	const folders = discovery.plugins.filter(matches);
	const sources = list.sources.filter((row) => row.repository === outputRepository);
	if (!sources.length) return !folders.length;
	const source = sources[0];
	if (
		sources.length !== 1 ||
		!source?.admitted ||
		source.state.kind !== "ready" ||
		source.case !== "current" ||
		source.pending !== null ||
		!folders.length
	)
		return false;
	return folders.every(({ origin, manifest, verdict }) => {
		if (!manifest || origin !== "installed" || verdict.kind !== "chosen" || owed.plugins[manifest.name]) return false;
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
				allowed: self.derive([sources], ([list]) => approvedOutput(list)),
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
