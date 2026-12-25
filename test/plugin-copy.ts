// The plugin as a test server loads it.

import { cp, mkdir, mkdtemp, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

/**
 * The plugin's files in a folder of their own, without its `node_modules` (Pi Roam's own plugins lie there: a plugin
 * never holds another). Under the home's cache, not `/tmp`, whose many entries slow every build under it.
 */
export async function pluginCopy(): Promise<string> {
	const parent = join(homedir(), ".cache", "badlogic-voice-test");
	await mkdir(parent, { recursive: true });
	const copy = await mkdtemp(join(parent, "plugin-"));
	for (const name of await readdir(ROOT))
		if ((/\.(ts|tsx|css|json|md)$/.test(name) && name !== "package-lock.json") || name === "voice")
			await cp(join(ROOT, name), join(copy, name), { recursive: true });
	return copy;
}
