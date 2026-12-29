import { allow, constant, deny, type FacetHost, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { ServerRuntime, type SourcesListing } from "@earendil-works/pi-roam/v1/server";
import { OutputSource, outputRepository } from "./voice/output-source.ts";

const url = "https://github.com/anulman/pi-roam-audio";
const revision = "cfd117fc63f18bd23b538285d1e76d5dd6405f0b";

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
