// The plugin as people install it: `node scripts/package.mjs <folder>` puts into <folder> what `files` in package.json
// names, with the speech server for every system from bin/, and no source of it, no test and no dev dependency.
//
// A Pi installs a plugin from git by fetching one commit whole, so the executables must be in the commit it fetches.
// They are kept out of the branches people work on: CI puts this folder on the `release` branch, a commit per release
// (.github/workflows/speech.yml), and that is what is installed (`…/pi-roam-voice@release`).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The systems `executableName` (own-process.ts) knows a file for. */
const SYSTEMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "windows-arm64.exe", "windows-x64.exe"];

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const [out] = process.argv.slice(2);
if (out === undefined) throw new Error("usage: node scripts/package.mjs <folder>");
const target = resolve(out);
if (existsSync(target) && readdirSync(target).length > 0) throw new Error(`${target} is not empty`);

for (const system of SYSTEMS) {
	const file = join(root, "bin", `pi-speech-${system}`);
	if (!existsSync(file)) throw new Error(`${file} is missing: speech/scripts/cross.sh or CI builds it`);
	chmodSync(file, 0o755);
}

// npm knows what `files` means; Node's own npm, wherever this Node is.
const work = mkdtempSync(join(tmpdir(), "voice-package-"));
try {
	const npm = process.platform === "win32" ? "npm.cmd" : "npm";
	const [packed] = JSON.parse(
		execFileSync(npm, ["pack", "--json", "--ignore-scripts", "--pack-destination", work], {
			cwd: root,
			encoding: "utf8",
			shell: process.platform === "win32",
		}),
	);
	mkdirSync(target, { recursive: true });
	execFileSync("tar", ["-xzf", join(work, packed.filename), "-C", target, "--strip-components", "1"]);
} finally {
	rmSync(work, { recursive: true, force: true });
}

// What only developing needs would be looked up by the Pi's `npm install`: this package has nothing to install.
const manifest = JSON.parse(readFileSync(join(target, "package.json"), "utf8"));
for (const name of ["devDependencies", "overrides", "scripts", "files"]) delete manifest[name];
writeFileSync(join(target, "package.json"), `${JSON.stringify(manifest, null, "\t")}\n`);

const files = readdirSync(target, { recursive: true, withFileTypes: true })
	.filter((entry) => entry.isFile())
	.map((entry) =>
		join(entry.parentPath, entry.name)
			.slice(target.length + 1)
			.replaceAll("\\", "/"),
	)
	.sort();
const wrong = files.filter((file) =>
	/^(speech|test|scripts|node_modules|\.github)\/|\.rs$|Cargo|\.onnx$|\.part$/.test(file),
);
if (wrong.length > 0) throw new Error(`not for the package: ${wrong.join(", ")}`);
const found = files.filter((file) => file.startsWith("bin/")).map((file) => file.slice("bin/pi-speech-".length));
if (found.join() !== SYSTEMS.join()) throw new Error(`bin/ holds ${found.join(", ")}`);
let bytes = 0;
for (const file of files) {
	const { size } = statSync(join(target, file));
	bytes += size;
	if (file.startsWith("bin/"))
		console.log(
			`${createHash("sha256")
				.update(readFileSync(join(target, file)))
				.digest("hex")}  ${file} (${size})`,
		);
}
console.log(`${files.length} files, ${(bytes / 1e6).toFixed(1)} MB in ${target}`);
