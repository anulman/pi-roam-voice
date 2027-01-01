import assert from "node:assert/strict";
import { it } from "node:test";
import type { PiRoamPrincipal, PluginName, PluginSourceKey } from "@earendil-works/pi-roam/v1";
import { BACKGROUND_CONTEXT, contribute, createHost, defineFacet, plugin } from "@earendil-works/pi-roam/v1";
import type { ListedSource } from "@earendil-works/pi-roam/v1/server";
import { approvedOutput } from "../output-source.ts";
import { deployment } from "../room-lease.ts";
import { Output, registerOutput, resolveOutput } from "../voice/output-facet.ts";
import { npmAudio, outputRepository, outputRevision } from "../voice/output-source.ts";

it("only allows the installed playback commit, not another ref at the same repository", () => {
	const commit = "aeca8de45fba4cd54cee17b8521c598b1df4a02d";
	const url = "https://github.com/anulman/pi-roam-audio";
	const running = { kind: "git", url, ref: { kind: "commit" }, commit } as const;
	const source: ListedSource = {
		source: "git:github.com/anulman/pi-roam-audio" as PluginSourceKey,
		repository: "git-pi-roam-audio-wjc2uisaqpisp",
		label: `git:github.com/anulman/pi-roam-audio@${commit}`,
		request: `git:${url}@${commit}`,
		admitted: true,
		pinned: true,
		running,
		pending: null,
		layer: "app",
		case: "current",
		state: { kind: "ready" },
		listedIn: null,
		generation: null,
		shadows: [],
		revision: 1,
		wanted: null,
		boundary: [],
	};
	const allowed = (changes: Partial<ListedSource>) =>
		approvedOutput({ kind: "ready", sources: [{ ...source, ...changes }], updateChecks: null });
	assert.equal(allowed({}), true);
	const voice: ListedSource = {
		...source,
		source: "git:github.com/anulman/pi-roam-voice" as PluginSourceKey,
		repository: "git-pi-roam-voice-qh6hfixjg3hei",
		running: { ...running, url: "https://github.com/anulman/pi-roam-voice" },
	};
	const plugins = (...names: string[]) =>
		names.map((plugin) => ({
			plugin: plugin as PluginName,
			switch: { kind: "free", on: true, from: "app" } as const,
		}));
	const routes = plugins("anulman.audio", "badlogic.voice");
	const list = { kind: "ready", sources: [source, voice], updateChecks: null } as const;
	const clean = { plugins: {}, repositories: [] };
	assert(deployment(list, routes, clean));
	assert(!deployment(list, [...routes, ...plugins("anulman.music")], clean));
	assert(!deployment(list, routes, { ...clean, plugins: { "anulman.music": "on" } }));
	assert(!deployment({ ...list, sources: [source] }, routes, clean));
	assert.equal(approvedOutput({ kind: "ready", sources: [source, source], updateChecks: null }), false);
	assert.equal(allowed({ running: { ...running, commit: "5a91e5608b56054cc873043d253a0fb05c85fa21" } }), false);
	assert.equal(allowed({ running: { ...running, commit: "0".repeat(40) } }), false);
	assert.equal(allowed({ running: { ...running, ref: { kind: "tag", name: "v0.2.0" } } }), false);
	assert.equal(allowed({ running: { ...running, url: `${url}-other` } }), false);
	assert.equal(allowed({ pending: { kind: "remove", why: "uninstall" } }), false);
	assert.equal(allowed({ admitted: false }), false);
	assert.equal(allowed({ case: "changed" }), false);
});

it("seals the typed playback route and ignores lookalike contributors", async () => {
	const voice = { name: "git-pi-roam-voice-qh6hfixjg3hei", facet: defineFacet(registerOutput) };
	const participant = { preview: () => assert.fail(), openDuplex: () => assert.fail("unexpected capture") };
	const audio = plugin("anulman.audio");
	const providers = audio.registry<object, object | undefined>("providers", { version: 1 });
	for (const kind of ["impostor", "untyped", "other", "approved", "npm"]) {
		const host = createHost<PiRoamPrincipal>({ onError: (error) => assert.fail(error.kind) });
		let marker: object | undefined;
		const peer = {
			name: kind === "impostor" ? "git-other" : kind === "npm" ? npmAudio : outputRepository,
			facet: defineFacet((host, self) => {
				host.serve(providers, { compose: (rows) => rows[0]?.value });
				const ports = { provider: (key: object) => (key === marker ? participant : undefined) };
				if (kind === "untyped") self.contribute(Output, ports);
				else
					contribute(host, audio.id(kind === "other" ? "other" : "routes"), (life) =>
						life.contribute(Output, ports),
					);
			}),
		};
		try {
			await host.load([voice, peer], BACKGROUND_CONTEXT);
			marker = (await host.registry(providers, BACKGROUND_CONTEXT)).value;
			assert.deepEqual(marker, { audio: outputRevision, npmAudio: "0.10" });
			assert.ok(Object.isFrozen(marker));
			const offer = (await host.registry(Output, BACKGROUND_CONTEXT)).value;
			if (kind === "approved" || kind === "npm") {
				assert.ok(offer);
				assert.deepEqual(Reflect.ownKeys(offer), []);
				assert.equal(resolveOutput({}, outputRepository), undefined);
				assert.equal(resolveOutput(offer, peer.name), participant);
			} else assert.equal(offer, undefined);
		} finally {
			await host.close(BACKGROUND_CONTEXT);
		}
	}
});

it("accepts the running Audio patch, never an ambiguous install or a prerelease", () => {
	const artifact = { kind: "npm", name: "pi-roam-audio", version: "0.10.3" } as const;
	const source: ListedSource = {
		source: "npm:pi-roam-audio" as PluginSourceKey,
		repository: "npm-pi-roam-audio-sogc5c67vr76d",
		label: "npm:pi-roam-audio@^0.10.0",
		request: "npm:pi-roam-audio@^0.10.0",
		pinned: false,
		admitted: true,
		running: artifact,
		pending: null,
		layer: "app",
		case: "current",
		state: { kind: "ready" },
		listedIn: null,
		generation: null,
		shadows: [],
		revision: 1,
		wanted: null,
		boundary: [],
	};
	const list = (...sources: ListedSource[]) => ({ kind: "ready" as const, sources, updateChecks: null });
	assert(approvedOutput(list(source)));
	assert(approvedOutput(list({ ...source, pinned: true, request: "npm:pi-roam-audio@0.10.3" })));
	assert(!approvedOutput(list(source, { ...source, repository: outputRepository })));
	for (const version of ["0.9.9", "0.11.0", "0.10.5-beta", "0.0.0-stage"])
		assert(!approvedOutput(list({ ...source, running: { ...artifact, version } })));
	assert(!approvedOutput(list({ ...source, shadows: ["file"] })));
	assert(!approvedOutput(list({ ...source, pending: { kind: "remove", why: "removing" } })));
});
