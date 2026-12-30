import assert from "node:assert/strict";
import { it } from "node:test";
import type { PiRoamPrincipal, PluginSourceKey } from "@earendil-works/pi-roam/v1";
import { BACKGROUND_CONTEXT, contribute, createHost, defineFacet, plugin } from "@earendil-works/pi-roam/v1";
import type { ListedSource } from "@earendil-works/pi-roam/v1/server";
import { approvedOutput } from "../output-source.ts";
import { Output, registerOutput, resolveOutput } from "../voice/output-facet.ts";
import { outputRepository, outputRevision } from "../voice/output-source.ts";

it("only allows the installed playback commit, not another ref at the same repository", () => {
	const commit = "cdeeb0dce24cd87672dad4729e1c41e4d177e425";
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
	for (const kind of ["impostor", "untyped", "other", "approved"]) {
		const host = createHost<PiRoamPrincipal>({ onError: (error) => assert.fail(error.kind) });
		let marker: object | undefined;
		const peer = {
			name: kind === "impostor" ? "git-other" : outputRepository,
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
			assert.deepEqual(marker, { audio: outputRevision });
			assert.ok(Object.isFrozen(marker));
			const offer = (await host.registry(Output, BACKGROUND_CONTEXT)).value;
			if (kind === "approved") {
				assert.ok(offer);
				assert.deepEqual(Reflect.ownKeys(offer), []);
				assert.equal(resolveOutput({}), undefined);
				assert.equal(resolveOutput(offer), participant);
			} else assert.equal(offer, undefined);
		} finally {
			await host.close(BACKGROUND_CONTEXT);
		}
	}
});
