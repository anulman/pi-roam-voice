import { allow, constant, deny, type FacetHost, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { ServerRuntime, type SourcesListing } from "@earendil-works/pi-roam/v1/server";
import { OutputSource, outputRepository } from "./voice/output-source.ts";

const url = "https://github.com/anulman/pi-roam-audio";
const revision = "08963f8d3ea88e81909b859f5b6056f87d2dd1a0";

export function approvedOutput(list: SourcesListing): boolean {
	if (list.kind !== "ready") return false;
	const source = list.sources.find((row) => row.repository === outputRepository);
	return (
		!!source &&
		source.admitted &&
		source.pinned &&
		source.case === "current" &&
		source.state.kind === "ready" &&
		source.pending === null &&
		source.running?.kind === "git" &&
		source.running.url === url &&
		source.running.commit === revision &&
		source.running.ref.kind === "commit"
	);
}

export function serveOutputSource(host: FacetHost<PiRoamPrincipal>) {
	host.serve(
		OutputSource,
		(_params, _principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			const sources = self.follow((observer, ctx) => runtime.value.plugins.sources.listed(observer, ctx));
			return { allowed: self.derive([sources], ([list]) => approvedOutput(list)) };
		},
		{
			admit: (_params, principal) =>
				constant(principal.kind === "person" ? allow({}) : deny("Voice mode is for signed-in people")),
		},
	);
}
