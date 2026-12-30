import {
	allow,
	constant,
	deny,
	type FacetHost,
	type FacetSelf,
	type PiRoamPrincipal,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { debug, Proof } from "./debug-contract.ts";
import { diagnosticCodes } from "./diagnostics.ts";

const revision = "49a9924f6a4e414c17d8ce65f199993329347e64";
export function declare(host: FacetHost<PiRoamPrincipal>, self: FacetSelf) {
	const declarations = debug.registry<object, unknown>("catalog", { version: 1 });
	self.contribute(declarations, { name: "voice", codes: diagnosticCodes, scoped: true });
	host.serve(
		Proof,
		(_p, _who, _a, live) => {
			const runtime = live.registry(ServerRuntime);
			const sources = live.follow((o, c) => runtime.value.plugins.sources.listed(o, c));
			return {
				trusted: live.derive([sources], ([s]) => {
					if (s.kind !== "ready") return false;
					const rows = s.sources.filter((x) => x.repository === "git-pi-roam-plugdebug-aj3hevhitimyl");
					const r = rows[0];
					return (
						rows.length === 1 &&
						r?.admitted === true &&
						r.pinned &&
						!r.shadows.length &&
						!r.pending &&
						r.case === "current" &&
						r.state.kind === "ready" &&
						r.running?.kind === "git" &&
						r.running.ref.kind === "commit" &&
						r.running.url === "https://github.com/anulman/pi-roam-plugdebug" &&
						r.running.commit === revision
					);
				}),
			};
		},
		{ admit: (_p, who) => constant(who.kind === "person" ? allow({}) : deny("Person only")) },
	);
}
