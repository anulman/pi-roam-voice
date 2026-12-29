import type { FacetHost, PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { voicePlugin } from "../plugin.ts";
import type { OutputParticipant } from "./output.ts";
import { outputRepository } from "./output-source.ts";
export const Output = voicePlugin.registry<OutputParticipant, OutputParticipant | undefined>("output-participant", {
	version: 1,
});

export function registerOutput(host: FacetHost<PiRoamPrincipal>) {
	host.serve(Output, {
		compose: (entries) => {
			const trusted = entries.filter(({ plugin, type }) => type === undefined && plugin === outputRepository);
			return trusted.length === 1 ? trusted[0]?.value : undefined;
		},
	});
}
