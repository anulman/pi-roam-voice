// Voice mode's store on the server (`VoiceStore`): one row per speech service (its address and its token's handle in
// Secrets, `""` while none is set), and one saying whether it runs on this machine instead, keyed by the thing's id. There is one (the seeded one in Global); the voice room,
// the samples and the voices read the first row. Server code of this plugin only: it checks no caller (the things
// layer admits them).

import {
	bool,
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

/** Whether a speech service is the plugin's own server on this machine. */
const StoredOwn = obj({ speech: str(), on: bool() });

export const VoiceStore = voicePlugin.local("store", {
	version: 2,
	params: {},
	members: {
		speeches: queries(StoredSpeech, { one: obj({ speech: str() }), all: obj({}) }),
		/** Sets what is given of a service's row (null: kept), making it when it isn't there. */
		setSpeech: method(obj({ speech: str(), url: union([str(), nul()]), token: union([str(), nul()]) })),
		own: queries(StoredOwn, { one: obj({ speech: str() }), all: obj({}) }),
		setOwn: method(obj({ speech: str(), on: bool() })),
		clearSpeech: method(obj({ speech: str() })),
	},
});

/** One row per speech service. */
const Speeches = voicePlugin.table("speeches", {
	version: 1,
	columns: { speech: str(), url: str(), token: str() },
	key: ["speech"],
});

/** One row per speech service that was ever asked to run on this machine; none: it doesn't. */
const Owns = voicePlugin.table("own", {
	version: 1,
	columns: { speech: str(), on: bool() },
	key: ["speech"],
});

/** Serves `VoiceStore` on `host`. */
export function serveStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(VoiceStore, (_params, self) => {
		const speeches = self.table(Speeches);
		const owns = self.table(Owns);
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
			own: self.queries(
				owns,
				{ map: ({ speech, on }) => ({ speech, on }), reads: ["speech", "on"] },
				{
					one: ({ speech }: { speech: string }) => query(Owns).where((row) => eq(row.speech, speech)),
					all: (_args: Record<string, never>) => query(Owns),
				},
			),
			setOwn: ({ speech, on }, ctx) =>
				self.tx(async (tx) => {
					tx.put(owns, { speech, on });
					return null;
				}, ctx),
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
					tx.delete(owns, { speech });
					return null;
				}, ctx),
		};
	});
}
