// Offline test of src/media.ts: the limits on one message's files together.
// Run after `npm run build`: node test/media-sim.mjs
import path from "node:path"; import fs from "node:fs"; import os from "node:os";
process.env.OPENCLAW_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bcb-media-sim-"));
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const { downloadAll } = await import(path.join(root, "dist/src/media.js"));
const { hooks } = await import(path.join(root, "dist/src/client.js"));
let n = 0; const check = (c, what) => { n++; if (!c) { console.error("FAIL:", what); process.exit(1); } console.log("ok:", what); };
let calls = 0, size = 1000, slow = 0;
hooks.e2eFile = async (url, max, signal) => {
  calls++;
  if (slow) await new Promise((res, rej) => { const t = setTimeout(res, slow); signal.addEventListener("abort", () => { clearTimeout(t); rej(new Error("aborted")); }); });
  if (size > max) throw Object.assign(new Error("big"), { tooLarge: true });
  return { bytes: Buffer.alloc(size, 65), mime: "text/plain", name: "a.txt" };
};
const files = k => Array.from({ length: k }, (_, i) => ({ kind: "file", url: `https://x/${i}`, name: `f${i}.txt`, mime: "text/plain" }));
const L = { files: 5, bytes: 10_000, ms: 5000 };
let r = await downloadAll(files(3), 4000, undefined, L);
check(r.got.length === 3 && !r.problems.length, "a normal message: every file");
calls = 0; r = await downloadAll(files(50), 4000, undefined, L);
check(r.got.length === 5 && calls === 5 && /^45 more files/.test(r.problems.join()), "too many files: the first ones, and the person is told about the rest");
size = 4000; calls = 0; r = await downloadAll(files(5), 4000, undefined, L);
check(r.got.length === 2 && calls === 3 && /^3 more files/.test(r.problems.join()), "too much altogether: it stops at the total");
size = 5000; r = await downloadAll(files(1), 4000, undefined, L);
check(/f0\.txt is over/.test(r.problems.join()), "one file over its own limit says so");
size = 10; slow = 300; let t = Date.now(); r = await downloadAll(files(5), 4000, undefined, { ...L, ms: 500 });
check(Date.now() - t < 900 && r.got.length === 1, "slow files: one time limit for the whole message");
const stop = new AbortController(); setTimeout(() => stop.abort(), 100); t = Date.now(); r = await downloadAll(files(5), 4000, stop.signal, L);
check(Date.now() - t < 400 && r.got.length === 0, "stopping the task stops the downloads");
fs.rmSync(process.env.OPENCLAW_STATE_DIR, { recursive: true, force: true });
console.log(`All ${n} checks passed.`); process.exit(0);
