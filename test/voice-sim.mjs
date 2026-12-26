// Offline test of src/voice.ts: spoken replies become voice notes. Needs ffmpeg for the conversions.
// Run after `npm run build`: node test/voice-sim.mjs
import path from "node:path"; import fs from "node:fs"; import os from "node:os"; import { execFileSync } from "node:child_process";
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const { asVoiceNote, mp4Seconds } = await import(path.join(root, "dist/src/voice.js"));
let n = 0; const check = (c, what) => { n++; if (!c) { console.error("FAIL:", what); process.exit(1); } console.log("ok:", what); };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bcb-voice-sim-"));
const make = (name, secs, ...codec) => { const p = path.join(dir, name); execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=300:duration=${secs}`, ...codec, p]); return { data: fs.readFileSync(p).toString("base64"), filename: name }; };
for (const [name, ...codec] of [["reply.mp3"], ["reply.wav"], ["reply.ogg", "-c:a", "libopus"], ["reply.opus", "-c:a", "libopus"]]) {
  const v = await asVoiceNote(make(name, 12, ...codec));
  check(v.filename === "Voice note 0:12.m4a" && v.mime === "audio/mp4" && Math.abs(mp4Seconds(Buffer.from(v.data, "base64")) - 12) < 0.2, `${name} becomes a voice note with its length`);
}
const m4a = make("said.m4a", 75, "-c:a", "aac"), same = await asVoiceNote(m4a);
check(same.filename === "Voice note 1:15.m4a" && same.data === m4a.data, "AAC sound is only renamed");
const pdf = { data: "JVBERi0=", filename: "a.pdf", mime: "application/pdf" };
check(await asVoiceNote(pdf) === pdf, "a file that isn't sound stays as it is");
const bad = { data: Buffer.from("not sound").toString("base64"), filename: "x.mp3", mime: "audio/mpeg" };
check(await asVoiceNote(bad) === bad, "sound that can't be read goes out unchanged");
check(!fs.readdirSync(os.tmpdir()).some(f => f.startsWith("bcb-voice-") && !f.startsWith("bcb-voice-sim-")), "nothing is left on the disk");
fs.rmSync(dir, { recursive: true, force: true });
console.log(`All ${n} checks passed.`);
