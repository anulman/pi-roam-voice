// The speech service on the server: the Speech service kind (its address in the store, its token in Secrets), what
// people see of it (`VoiceService`: its engines and voices, asked again when its address or token changes, and a
// voice room's single-use address), the token drop, and the helpers the bridge and the routes use (the service as
// it is now, its token lent to one call and cleared after).

import { randomBytes } from "node:crypto";
import {
	allow,
	bool,
	type Ctx,
	constant,
	deny,
	type FacetHost,
	forbidden,
	method,
	nul,
	type PiRoamPrincipal,
	type SessionId,
	str,
	type ThingId,
	union,
	until,
} from "@earendil-works/pi-roam/v1";
import { callerKey, SessionAccess, thingServer } from "@earendil-works/pi-roam/v1/server";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { ROOM_PATH, SpeechKind, TOKEN_PATH, VoiceService, Voices } from "./contract.ts";
import { OwnSpeech, ownAddress } from "./own-speech.ts";
import { voicePlugin } from "./plugin.ts";
import { VoiceStore } from "./store.ts";

/** How long a token drop's address takes a token. */
const DROP_MS = 5 * 60_000;

/** How long the service may take to answer `/voices`. */
const VOICES_TIMEOUT_MS = 10_000;

/** An address as stored: no trailing slash. */
export const normalizeUrl = (url: string): string => url.trim().replace(/\/+$/, "");

/**
 * What the server knows of the speech service now (in memory, host lifetime): whether it has an address and a token,
 * its voices (null while it has none or doesn't answer), why not, and `refresh` asking it again.
 */
export const ServiceState = voicePlugin.local("service-state", {
	version: 1,
	params: {},
	members: {
		configured: bool(),
		voices: union([Voices, nul()]),
		failure: union([str(), nul()]),
		refresh: method(),
	},
});

/** The token drops not used yet: the address's nonce, its service and when it ends (in memory, never written). */
const drops = new Map<string, { readonly speech: string; readonly expiresAt: number }>();

/** The speech service a token drop's `nonce` is for, used up now; none for an unknown or expired one. */
export function takeDrop(nonce: string): string | undefined {
	const now = Date.now();
	for (const [key, drop] of drops) if (drop.expiresAt < now) drops.delete(key);
	const found = drops.get(nonce);
	drops.delete(nonce);
	return found?.speech;
}

/** The speech service in use: its address, and its token's handle in Secrets, or the token of the one run here. */
export type SpeechAddress = { readonly speech: string; readonly url: string } & (
	| { readonly token: string }
	| { readonly ownToken: string }
);

/** The speech service in use (the first: there is one), none while it has no address or token, or isn't ready here. */
export async function currentSpeech(ctx: Ctx): Promise<SpeechAddress | undefined> {
	const store = await ctx.get(VoiceStore, {});
	const own = (await store.own.all.page({}, 10, ctx)).items.find((row) => row.on);
	if (own !== undefined) {
		const address = ownAddress();
		return address && { speech: own.speech, url: address.url, ownToken: address.token };
	}
	const rows = (await store.speeches.all.page({}, 10, ctx)).items;
	return rows.find((row) => row.url !== "" && row.token !== "");
}

/** Runs `use` with the speech service's token, cleared after. */
export async function withToken<T>(speech: SpeechAddress, ctx: Ctx, use: (token: string) => Promise<T>): Promise<T> {
	if ("ownToken" in speech) return use(speech.ownToken);
	const secrets = await ctx.get(Secrets, {});
	return withSecret(
		secrets,
		{ thing: speech.speech as ThingId, token: speech.token as never },
		(value) => use(new TextDecoder().decode(value)),
		ctx,
	);
}

/** Puts `token` in Secrets for speech service `speech` (replacing its last one), its handle in the store. */
export async function storeToken(speech: string, token: string, ctx: Ctx): Promise<void> {
	const store = await ctx.get(VoiceStore, {});
	const secrets = await ctx.get(Secrets, {});
	const value = new TextEncoder().encode(token);
	try {
		const found = (await store.speeches.one.page({ speech }, 1, ctx)).items[0];
		if (found !== undefined && found.token !== "")
			await secrets.replace({ thing: speech as ThingId, token: found.token as never, value }, ctx);
		else
			await store.setSpeech(
				{ speech, url: null, token: await secrets.put({ thing: speech as ThingId, value }, ctx) },
				ctx,
			);
	} finally {
		value.fill(0);
	}
}

/** The service's voices (`GET /voices`); throws with why when it doesn't answer or answers something else. */
export async function fetchVoices(speech: SpeechAddress, ctx: Ctx): Promise<Voices> {
	const reply = await withToken(speech, ctx, (token) =>
		fetch(`${speech.url}/voices`, {
			headers: { Authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(VOICES_TIMEOUT_MS),
		}),
	);
	if (!reply.ok) throw new Error(`HTTP ${reply.status}`);
	const voices = voicesOf(await reply.json());
	if (voices === null) throw new Error("an unexpected answer to /voices");
	return voices;
}

/** `/voices`' answer as `Voices`, null when it has another shape. */
export function voicesOf(answer: unknown): Voices | null {
	const value = answer as {
		engines?: {
			id?: unknown;
			name?: unknown;
			streaming?: unknown;
			voices?: { id?: unknown; name?: unknown }[];
			languages?: { id?: unknown; name?: unknown }[];
			defaultLanguage?: unknown;
		}[];
		default?: { engine?: unknown; voice?: unknown; language?: unknown };
	} | null;
	if (!Array.isArray(value?.engines) || typeof value.default?.engine !== "string") return null;
	const text = (x: unknown) => (typeof x === "string" ? x : "");
	return {
		engines: value.engines.map((engine) => ({
			id: text(engine.id),
			name: text(engine.name),
			streaming: engine.streaming === true,
			voices: (Array.isArray(engine.voices) ? engine.voices : []).map((voice) => ({
				id: text(voice.id),
				name: text(voice.name),
			})),
			languages: (Array.isArray(engine.languages) ? engine.languages : []).map((language) => ({
				id: text(language.id),
				name: text(language.name),
			})),
			...(typeof engine.defaultLanguage === "string" ? { defaultLanguage: engine.defaultLanguage } : {}),
		})),
		default: {
			engine: text(value.default.engine),
			voice: text(value.default.voice),
			...(typeof value.default.language === "string" ? { language: value.default.language } : {}),
		},
	};
}

/** Whether `principal` may send to session `session`'s agent (Send on its agent thing), as its answer is now. */
export async function maySend(session: SessionId, principal: PiRoamPrincipal, ctx: Ctx): Promise<boolean> {
	const access = await ctx.get(SessionAccess, { session, callerKey: callerKey(principal) });
	const watched = await access.answer.watch(ctx);
	const answer = watched.value;
	await watched.stop();
	return answer?.ticks.includes("send") ?? false;
}

/** The refusal of anyone but a signed-in person. */
const NOT_PERSON = deny("badlogic.voice: voice mode is a signed-in person's");

/** Serves the Speech service kind, `ServiceState` and `VoiceService` on `host`. */
export function serveSpeech(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(ServiceState, (_params, self) => {
		const configured = self.writable(false);
		const voices = self.writable<Voices | null>(null);
		const failure = self.writable<string | null>(null);
		// Asks run one after another; one asked while one runs asks once more after it.
		let running: Promise<void> | undefined;
		let again = false;
		const ask = async (ctx: Ctx): Promise<void> => {
			do {
				again = false;
				const speech = await currentSpeech(ctx);
				configured.set(speech !== undefined);
				if (speech === undefined) {
					voices.set(null);
					failure.set(null);
					continue;
				}
				try {
					const found = await fetchVoices(speech, ctx);
					voices.set(found);
					failure.set(null);
				} catch (error) {
					voices.set(null);
					failure.set(error instanceof Error ? error.message : String(error));
				}
			} while (again);
		};
		const refresh = async (ctx: Ctx): Promise<null> => {
			if (running !== undefined) {
				again = true;
				await running;
				return null;
			}
			running = ask(ctx).finally(() => {
				running = undefined;
			});
			await running;
			return null;
		};
		// The one run here comes and goes: asked again at each change.
		const own = self.get(OwnSpeech, {});
		self.onLive(async (ctx) => {
			for (;;) {
				const { phase } = own.progress.value;
				await refresh(ctx);
				await until(own.progress, (now) => now.phase !== phase, ctx);
			}
		});
		return {
			configured: self.derive([configured], ([value]) => value),
			voices: self.derive([voices], ([value]) => value),
			failure: self.derive([failure], ([value]) => value),
			refresh,
		};
	});

	host.serve(
		VoiceService,
		(_params, principal, _admitted, self) => {
			const state = self.get(ServiceState, {});
			const signIns = self.get(SignIns, {});
			// A service that didn't answer is asked again whenever someone starts looking.
			self.onLive(async (ctx) => {
				if (state.failure.value !== null) await state.refresh(ctx);
			});
			return {
				configured: state.configured,
				voices: state.voices,
				failure: state.failure,
				refresh: (ctx) => state.refresh(ctx),
				roomUrl: async ({ session, conversation }, ctx) => {
					// The calling sign-in, not the object's principal: one object serves every sign-in of the person.
					const signedIn = ctx.principal as PiRoamPrincipal | undefined;
					if (signedIn?.kind !== "person" || signedIn.signIn === undefined)
						throw forbidden("badlogic.voice: the voice room needs a person's sign-in");
					if (!(await maySend(session, principal, ctx)))
						throw forbidden("badlogic.voice: you may not send to this session's agent");
					const path = `${ROOM_PATH}/${session}/${conversation}`;
					return (await signIns.urlToken({ signIn: signedIn.signIn, path }, ctx)) as { url: string };
				},
			};
		},
		{ admit: (_params, principal) => constant(principal.kind === "person" ? allow({}) : NOT_PERSON) },
	);

	thingServer(host, SpeechKind, {
		implement: ({ thing, self }) => {
			const store = self.get(VoiceStore, {});
			const state = self.get(ServiceState, {});
			const own = self.get(OwnSpeech, {});
			const row = self.liveQuery(store.speeches.one, { speech: thing }, { first: 1 });
			const ownRow = self.liveQuery(store.own.one, { speech: thing }, { first: 1 });
			return {
				url: () => self.derive([row], ([{ rows }]) => rows[0]?.url ?? ""),
				tokenSet: () => self.derive([row], ([{ rows }]) => (rows[0]?.token ?? "") !== ""),
				own: () => self.derive([ownRow], ([{ rows }]) => rows[0]?.on ?? false),
				ownProgress: () => self.derive([own.progress], ([value]) => value),
				setOwn: async ({ own: on }, ctx) => {
					await store.setOwn({ speech: thing, on }, ctx);
					if (on) await own.tryAgain(ctx);
					await state.refresh(ctx);
					return null;
				},
				setUrl: async ({ url }, ctx) => {
					await store.setSpeech({ speech: thing, url: normalizeUrl(url), token: null }, ctx);
					await state.refresh(ctx);
					return null;
				},
				setToken: async ({ token }, ctx) => {
					await storeToken(thing, token.trim(), ctx);
					await state.refresh(ctx);
					return null;
				},
				tokenDrop: async () => {
					const nonce = randomBytes(24).toString("base64url");
					const expiresAt = Date.now() + DROP_MS;
					drops.set(nonce, { speech: thing, expiresAt });
					return { path: `${TOKEN_PATH}/${nonce}`, expiresAt: expiresAt as never };
				},
			};
		},
		// Version 1's holders bind: version 2 only added members.
		accepts: { 1: {} },
		making: async ({ thing }, ctx) => {
			await (await ctx.get(VoiceStore, {})).setSpeech({ speech: thing, url: null, token: null }, ctx);
		},
		deleted: async (thing, ctx) => {
			await (await ctx.get(VoiceStore, {})).clearSpeech({ speech: thing }, ctx);
		},
	});
}
