import { type FacetHost, type FacetSelf, type PiRoamPrincipal, plugin } from "@earendil-works/pi-roam/v1";
import type { OutputParticipant } from "./output.ts";
import { isAudio, outputRevision } from "./output-source.ts";

const audio = plugin("anulman.audio");
const providers = audio.registry<object, unknown>("providers", { version: 1 });
type Port = { provider(key: object): OutputParticipant | undefined };
export const Output = audio.registry<Port | undefined, object | undefined>(
	"provider-inbox-git-pi-roam-voice-qh6hfixjg3hei",
	{ version: 1 },
);

const offers = new WeakMap<object, { id: string; read: () => OutputParticipant | undefined }>();

export function resolveOutput(token: object, id: string) {
	const offer = offers.get(token);
	return offer?.id === id ? offer.read() : undefined;
}

export function registerOutput(host: FacetHost<PiRoamPrincipal>, self: FacetSelf) {
	const key = Object.freeze({ audio: outputRevision, npmAudio: "0.10" });
	self.contribute(providers, key);
	host.serve(Output, {
		compose(entries) {
			const matches = entries.filter(({ plugin }) => isAudio(plugin));
			const route = matches[0];
			if (
				entries.length !== 1 ||
				matches.length !== 1 ||
				route?.type !== audio.id("routes") ||
				route.version !== 1 ||
				!route.value
			)
				return;
			const port = route.value;
			const token = Object.freeze({});
			offers.set(token, { id: route.plugin, read: () => port.provider(key) });
			return token;
		},
	});
}
