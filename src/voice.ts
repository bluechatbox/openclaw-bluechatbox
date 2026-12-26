// Spoken replies as BlueChatBox voice notes. The apps know a voice note by its name ("Voice note 0:12.m4a") and by
// AAC sound (audio/mp4); they show an MP3 as music. OpenClaw's speech usually comes as MP3, so it's converted here
// with ffmpeg, through OpenClaw's own helper. Without ffmpeg the sound still goes out, as an ordinary audio file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const need = createRequire(import.meta.url);
let sdk: any;
const media = (): any => { if (sdk === undefined) { try { sdk = need("openclaw/plugin-sdk/media-runtime"); } catch { sdk = {}; } } return sdk; };

export type SentFile = { data: string; filename: string; mime?: string };
const AUDIO = new Set(["mp3", "m4a", "aac", "ogg", "oga", "opus", "wav", "webm", "flac", "caf"]);

/** What OpenClaw is told about this chat's voice delivery: any of these formats may be handed over as a voice note. */
export const ttsVoice = { synthesisTarget: "audio-file", transcodesAudio: true, audioFileFormats: [...AUDIO] } as const;

/** Length in seconds from an MP4 file's header (`mvhd`), or null when it isn't one. */
export function mp4Seconds(b: Buffer): number | null {
  if (b.length < 12 || b.toString("latin1", 4, 8) !== "ftyp") return null;
  const i = b.indexOf("mvhd", 0, "latin1");
  if (i < 0 || i + 36 > b.length) return null;
  const v1 = b[i + 4] === 1;
  const scale = b.readUInt32BE(i + (v1 ? 24 : 16));
  const length = v1 ? Number(b.readBigUInt64BE(i + 28)) : b.readUInt32BE(i + 20);
  const s = scale ? length / scale : 0;
  return s > 0 && s < 86400 ? s : null;
}

const clock = (s: number) => { const t = Math.max(1, Math.round(s)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; };

async function toM4a(bytes: Buffer, ext: string): Promise<Buffer | null> {
  const run = media().runFfmpeg;
  if (typeof run !== "function") return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bcb-voice-"));   // only this user can open it
  try {
    const from = path.join(dir, `in.${ext}`), to = path.join(dir, "out.m4a");
    fs.writeFileSync(from, bytes, { mode: 0o600 });
    await run(["-hide_banner", "-loglevel", "error", "-y", "-i", from, "-vn", "-map_metadata", "-1", "-ac", "1", "-ar", "44100", "-c:a", "aac", "-b:a", "48k", "-movflags", "+faststart", to], { timeoutMs: 60000 });
    return fs.readFileSync(to);
  } catch { return null; }   // no ffmpeg, or it couldn't read the sound
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** The file as a voice note, or unchanged when it isn't sound or can't be converted here. */
export async function asVoiceNote(f: SentFile): Promise<SentFile> {
  const ext = path.extname(f.filename).slice(1).toLowerCase();
  if (!AUDIO.has(ext)) return f;
  const bytes = Buffer.from(f.data, "base64");
  const ready = ext === "m4a" && bytes.includes("mp4a", 0, "latin1") ? bytes : await toM4a(bytes, ext);
  const seconds = ready && mp4Seconds(ready);
  if (!ready || !seconds) return f;
  return { data: ready.toString("base64"), filename: `Voice note ${clock(seconds)}.m4a`, mime: "audio/mp4" };
}
