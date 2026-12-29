import assert from "node:assert/strict";
import { it } from "node:test";
import type { PluginSourceKey } from "@earendil-works/pi-roam/v1";
import type { ListedSource } from "@earendil-works/pi-roam/v1/server";
import { approvedOutput } from "../output-source.ts";

it("only allows the installed playback commit, not another ref at the same repository", () => {
	const commit = "08963f8d3ea88e81909b859f5b6056f87d2dd1a0";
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
	assert.equal(allowed({ running: { ...running, commit: "0".repeat(40) } }), false);
	assert.equal(allowed({ running: { ...running, ref: { kind: "tag", name: "v0.2.0" } } }), false);
	assert.equal(allowed({ running: { ...running, url: `${url}-other` } }), false);
	assert.equal(allowed({ pending: { kind: "remove", why: "uninstall" } }), false);
	assert.equal(allowed({ admitted: false }), false);
	assert.equal(allowed({ case: "changed" }), false);
});
