// Voice mode's store on the server (`VoiceStore`): one row per speech service (its address and its token's handle in
// Secrets, `""` while none is set), keyed by the thing's id. There is one (the seeded one in Global); the voice room,
// the samples and the voices read the first row. Server code of this plugin only: it checks no caller (the things
// layer admits them).

import {
	eq,
	type FacetHost,
	method,
	nul,
	obj,
	type PiRoamPrincipal,
	queries,
	query,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { voicePlugin } from "./plugin.ts";

/** A speech service as stored: `token` is its secret's handle in Secrets, `""` while none is set. */
const StoredSpeech = obj({ speech: str(), url: str(), token: str() });

/** A speech service as stored (see `StoredSpeech`). */
export type SpeechRow = { readonly speech: string; readonly url: string; readonly token: string };

export const VoiceStore = voicePlugin.local("store", {
	version: 1,
	params: {},
	members: {
		speeches: queries(StoredSpeech, { one: obj({ speech: str() }), all: obj({}) }),
		/** Sets what is given of a service's row (null: kept), making it when it isn't there. */
		setSpeech: method(obj({ speech: str(), url: union([str(), nul()]), token: union([str(), nul()]) })),
		clearSpeech: method(obj({ speech: str() })),
	},
});

/** One row per speech service. */
const Speeches = voicePlugin.table("speeches", {
	version: 1,
	columns: { speech: str(), url: str(), token: str() },
	key: ["speech"],
});

/** Serves `VoiceStore` on `host`. */
export function serveStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(VoiceStore, (_params, self) => {
		const speeches = self.table(Speeches);
		return {
			speeches: self.queries(
				speeches,
				{ map: ({ speech, url, token }) => ({ speech, url, token }), reads: ["speech", "url", "token"] },
				{
					// The key.
					one: ({ speech }: { speech: string }) => query(Speeches).where((row) => eq(row.speech, speech)),
					all: (_args: Record<string, never>) => query(Speeches),
				},
			),
			setSpeech: ({ speech, url, token }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(speeches, { speech });
					if (row === undefined) tx.put(speeches, { speech, url: url ?? "", token: token ?? "" });
					else tx.update(speeches, { speech }, { url: url ?? row.url, token: token ?? row.token });
					return null;
				}, ctx),
			clearSpeech: ({ speech }, ctx) =>
				self.tx(async (tx) => {
					tx.delete(speeches, { speech });
					return null;
				}, ctx),
		};
	});
}
