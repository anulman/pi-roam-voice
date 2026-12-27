// Whether recordings hold the same sound as the first: `node compare.mjs <reference.wav> <other.wav> ...`, 16-bit mono as
// `pi-speech say` writes. At full precision, the same words from the same starting noise differ between systems only in
// the last places of their numbers: at least 50 dB below the sound itself (70 to 80 were seen). Less is a fault of that
// system's build. In 8 bits it says nothing: there every system has a take of its own.
import { readFileSync } from "node:fs";

const LEAST = 50;
const samples = (file) => {
	const bytes = readFileSync(file).subarray(44);
	return new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
};
const [reference, ...others] = process.argv.slice(2);
if (others.length === 0) throw new Error("usage: compare.mjs <reference.wav> <other.wav> ...");
const expected = samples(reference);
let failed = false;
for (const file of others) {
	const heard = samples(file);
	let sound = 0;
	let difference = 0;
	for (let n = 0; n < expected.length; n++) {
		sound += expected[n] ** 2;
		difference += (expected[n] - (heard[n] ?? 0)) ** 2;
	}
	const decibels = 10 * Math.log10(sound / Math.max(difference, 1e-9));
	const same = sound > 0 && heard.length === expected.length && decibels >= LEAST;
	failed ||= !same;
	console.log(`${same ? "ok  " : "FAIL"} ${file}: ${heard.length} samples, ${decibels.toFixed(1)} dB`);
}
process.exit(failed ? 1 : 0);
