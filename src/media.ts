// Photos and files for the BlueChatBox channel.
// Incoming: BlueChatBox puts attachments in message text as tokens:
//   images  ![image](URL#w=..&h=..)
//   files   [file:NAME|BYTES|MIME](URL)
// We turn those into local files that OpenClaw can read. Outgoing: local files go up through send_file as base64.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveMediaBuffer } from "openclaw/plugin-sdk/media-store";
import { loadCreds, DEFAULT_BASE, hooks } from "./client.js";

export const DEFAULT_MAX_IN_MB = 16;            // OpenClaw's own shared media limit is 16 MB by default (agents.defaults.mediaMaxMb)
export const MAX_OUT_BYTES = 10 * 1024 * 1024;  // BlueChatBox send_file data_base64 cap

export type Attachment = { kind: "image" | "file"; url: string; name?: string; bytes?: number; mime?: string; width?: number; height?: number };

const IMG = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g;
const FILE = /\[file:([^\]|]*)\|(\d+)\|([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g;

function dims(url: string): { width?: number; height?: number } {
  const h = url.split("#")[1];
  if (!h) return {};
  const p = new URLSearchParams(h);
  const w = Number(p.get("w")), hh = Number(p.get("h"));
  return { width: w > 0 ? w : undefined, height: hh > 0 ? hh : undefined };
}

export function parseAttachments(content: string): { text: string; items: Attachment[] } {
  const items: Attachment[] = [];
  let text = content;
  text = text.replace(FILE, (_m, name, bytes, mime, url) => {
    items.push({ kind: "file", url, name, bytes: Number(bytes), mime: mime || undefined, ...dims(url) });
    return "";
  });
  text = text.replace(IMG, (_m, url) => { items.push({ kind: "image", url, ...dims(url) }); return ""; });
  return { text: text.trim(), items };
}

const EXT: Record<string, string> = {
  "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "image/heic": ".heic",
  "application/pdf": ".pdf", "video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm",
  "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "audio/ogg": ".ogg", "audio/webm": ".webm", "audio/aac": ".aac",
  "text/plain": ".txt", "text/csv": ".csv", "text/markdown": ".md", "application/json": ".json", "application/zip": ".zip",
};
const MIME_BY_EXT: Record<string, string> = Object.fromEntries(Object.entries(EXT).map(([m, e]) => [e, m]));
MIME_BY_EXT[".jpeg"] = "image/jpeg"; MIME_BY_EXT[".htm"] = "text/html"; MIME_BY_EXT[".html"] = "text/html";

function safeName(name: string, mime?: string): string {
  let n = path.basename(name || "").replace(/[^\w.\- ]+/g, "_").replace(/^\.+/, "").trim().slice(0, 80);
  if (!n) n = "file";
  if (!path.extname(n) && mime && EXT[mime]) n += EXT[mime];
  return n;
}

export type Saved = { path: string; contentType?: string; fileName: string; bytes: number };
export type DownloadResult = { ok: true; saved: Saved } | { ok: false; reason: "too_large" | "failed"; name: string };

// Only download from BlueChatBox's own storage: https, a BlueChatBox or Supabase storage host, never an
// IP address or a local name, and no redirects. A link in a message can't make the gateway call anything else.
export function isAllowedAttachmentUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) return false;
  const host = u.hostname.toLowerCase();
  if (!host.includes(".") || /^[\d.]+$/.test(host) || host.includes(":") || host.startsWith("[")) return false;
  let base = "";
  try { base = new URL(loadCreds()?.baseUrl ?? DEFAULT_BASE).hostname.toLowerCase(); } catch {}
  const isBcb = host === "bluechatbox.com" || host.endsWith(".bluechatbox.com") || (!!base && host === base);
  const isStorage = host.endsWith(".supabase.co") && u.pathname.startsWith("/storage/v1/");
  return isBcb || isStorage;
}

export async function downloadAttachment(a: Attachment, maxBytes: number, signal?: AbortSignal): Promise<DownloadResult> {
  const fallback = a.kind === "image" ? "image" : "file";
  const name = safeName(a.name ?? fallback, a.mime);
  if (a.bytes && a.bytes > maxBytes) return { ok: false, reason: "too_large", name };
  // A file from an encrypted message: downloaded, checked and decrypted by e2e.ts.
  if (hooks.e2eFile) {
    try {
      const f = await hooks.e2eFile(a.url, maxBytes, signal);
      if (f) {
        const contentType = a.mime || f.mime || undefined;
        const fileName = safeName(a.name ?? f.name ?? fallback, contentType);
        const stored = await saveMediaBuffer(f.bytes, contentType, "inbound", maxBytes, fileName);
        return { ok: true, saved: { path: stored.path, contentType: stored.contentType ?? contentType, fileName, bytes: f.bytes.length } };
      }
    } catch (e: any) {
      return { ok: false, reason: e?.tooLarge ? "too_large" : "failed", name };
    }
  }
  if (!isAllowedAttachmentUrl(a.url)) return { ok: false, reason: "failed", name };
  try {
    const signals = [AbortSignal.timeout(30000), ...(signal ? [signal] : [])];
    const res = await fetch(a.url, { signal: AbortSignal.any(signals), redirect: "error" });
    if (!res.ok || !res.body) return { ok: false, reason: "failed", name };
    if (Number(res.headers.get("content-length") || 0) > maxBytes) return { ok: false, reason: "too_large", name };
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of res.body as any) {
      total += chunk.length;
      if (total > maxBytes) return { ok: false, reason: "too_large", name };
      chunks.push(Buffer.from(chunk));
    }
    const contentType = a.mime || res.headers.get("content-type")?.split(";")[0].trim() || undefined;
    const fileName = safeName(a.name ?? fallback, contentType);
    // Save into OpenClaw's own media store: it only lets the agent read inbound files from there.
    const stored = await saveMediaBuffer(Buffer.concat(chunks), contentType, "inbound", maxBytes, fileName);
    const file = stored.path;
    return { ok: true, saved: { path: file, contentType: stored.contentType ?? contentType, fileName, bytes: total } };
  } catch {
    return { ok: false, reason: "failed", name };
  }
}

// One message's files together: how many, how much, and how long, so no message can keep a chat waiting or fill the disk.
export const MESSAGE_LIMITS = { files: 20, bytes: 100 * 1024 * 1024, ms: 120_000 };
export async function downloadAll(items: Attachment[], maxBytes: number, signal?: AbortSignal, limits = MESSAGE_LIMITS): Promise<{ got: { a: Attachment; saved: Extract<DownloadResult, { ok: true }>["saved"] }[]; problems: string[] }> {
  const got: any[] = [], problems: string[] = [];
  const all = AbortSignal.any([AbortSignal.timeout(limits.ms), ...(signal ? [signal] : [])]);
  let left = limits.bytes, skipped = Math.max(0, items.length - limits.files);
  for (const a of items.slice(0, limits.files)) {
    if (all.aborted || left <= 0) { skipped++; continue; }
    const cap = Math.min(maxBytes, left);
    const r = await downloadAttachment(a, cap, all);
    if (r.ok) { got.push({ a, saved: r.saved }); left -= r.saved.bytes; continue; }
    // Too big for what's left of this message, though not for a file on its own.
    if (r.reason === "too_large" && cap < maxBytes) { skipped++; left = 0; continue; }
    problems.push(r.reason === "too_large" ? `${r.name} is over ${Math.round(maxBytes / 1048576)} MB` : `${r.name} could not be downloaded`);
  }
  if (skipped && !signal?.aborted) problems.push(`${skipped} more file${skipped > 1 ? "s" : ""}: that's too much for one message, so please send ${skipped > 1 ? "them" : "it"} separately`);
  return { got, problems };
}

// Never upload this plugin's own sign-in files, however a path reaches us (symlinks included).
function ownStateDir(): string {
  return path.join(process.env.OPENCLAW_STATE_DIR ?? path.join(os.homedir(), ".openclaw"), "bluechatbox");
}

export function readLocalFile(p: string): { data: string; filename: string; mime?: string } {
  const real = fs.realpathSync(p);
  const own = (() => { try { return fs.realpathSync(ownStateDir()); } catch { return ownStateDir(); } })();
  if (real === own || real.startsWith(own + path.sep)) throw new Error("That file can't be sent.");
  p = real;
  const st = fs.statSync(p);
  if (!st.isFile()) throw new Error(`${p} is not a file`);
  if (st.size > MAX_OUT_BYTES) throw new Error(`File is ${(st.size / 1048576).toFixed(1)} MB; BlueChatBox accepts up to 10 MB per file`);
  return { data: fs.readFileSync(p).toString("base64"), filename: path.basename(p), mime: MIME_BY_EXT[path.extname(p).toLowerCase()] };
}

// A location or meeting-point card: its text is only "📍 Shared a location" (in encrypted chats there is no place name),
// so the agent gets the coordinates and a map link from the card itself. Plain payload or decrypted body alike.
export function placeText(m: any): string {
  const loc = m?.location ?? m?.payload?.location;
  const lat = Number(loc?.lat), lng = Number(loc?.lng);
  if (!loc || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return "";
  const what = (m?.meeting_point ?? m?.payload?.meeting_point) ? "Meeting point" : "Location";
  const place = [loc.name, loc.address].filter((x: unknown) => typeof x === "string" && x.trim()).join(", ");
  const a = lat.toFixed(6), b = lng.toFixed(6);
  return `[${what}: ${a}, ${b}${place ? ` (${place})` : ""}, map: https://www.openstreetmap.org/?mlat=${a}&mlon=${b}#map=17/${a}/${b}]`;
}
