import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveMediaBuffer } from "openclaw/plugin-sdk/media-store";
import { loadCreds, DEFAULT_BASE, hooks } from "./client.js";
const DEFAULT_MAX_IN_MB = 16;
const MAX_OUT_BYTES = 10 * 1024 * 1024;
const IMG = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g;
const FILE = /\[file:([^\]|]*)\|(\d+)\|([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g;
function dims(url) {
  const h = url.split("#")[1];
  if (!h) return {};
  const p = new URLSearchParams(h);
  const w = Number(p.get("w")), hh = Number(p.get("h"));
  return { width: w > 0 ? w : void 0, height: hh > 0 ? hh : void 0 };
}
function parseAttachments(content) {
  const items = [];
  let text = content;
  text = text.replace(FILE, (_m, name, bytes, mime, url) => {
    items.push({ kind: "file", url, name, bytes: Number(bytes), mime: mime || void 0, ...dims(url) });
    return "";
  });
  text = text.replace(IMG, (_m, url) => {
    items.push({ kind: "image", url, ...dims(url) });
    return "";
  });
  return { text: text.trim(), items };
}
const EXT = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/heic": ".heic",
  "application/pdf": ".pdf",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/ogg": ".ogg",
  "audio/webm": ".webm",
  "audio/aac": ".aac",
  "text/plain": ".txt",
  "text/csv": ".csv",
  "text/markdown": ".md",
  "application/json": ".json",
  "application/zip": ".zip"
};
const MIME_BY_EXT = Object.fromEntries(Object.entries(EXT).map(([m, e]) => [e, m]));
MIME_BY_EXT[".jpeg"] = "image/jpeg";
MIME_BY_EXT[".htm"] = "text/html";
MIME_BY_EXT[".html"] = "text/html";
function safeName(name, mime) {
  let n = path.basename(name || "").replace(/[^\w.\- ]+/g, "_").replace(/^\.+/, "").trim().slice(0, 80);
  if (!n) n = "file";
  if (!path.extname(n) && mime && EXT[mime]) n += EXT[mime];
  return n;
}
function isAllowedAttachmentUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port && u.port !== "443") return false;
  const host = u.hostname.toLowerCase();
  if (!host.includes(".") || /^[\d.]+$/.test(host) || host.includes(":") || host.startsWith("[")) return false;
  let base = "";
  try {
    base = new URL(loadCreds()?.baseUrl ?? DEFAULT_BASE).hostname.toLowerCase();
  } catch {
  }
  const isBcb = host === "bluechatbox.com" || host.endsWith(".bluechatbox.com") || !!base && host === base;
  const isStorage = host.endsWith(".supabase.co") && u.pathname.startsWith("/storage/v1/");
  return isBcb || isStorage;
}
async function downloadAttachment(a, maxBytes, signal) {
  const fallback = a.kind === "image" ? "image" : "file";
  const name = safeName(a.name ?? fallback, a.mime);
  if (a.bytes && a.bytes > maxBytes) return { ok: false, reason: "too_large", name };
  if (hooks.e2eFile) {
    try {
      const f = await hooks.e2eFile(a.url, maxBytes, signal);
      if (f) {
        const contentType = a.mime || f.mime || void 0;
        const fileName = safeName(a.name ?? f.name ?? fallback, contentType);
        const stored = await saveMediaBuffer(f.bytes, contentType, "inbound", maxBytes, fileName);
        return { ok: true, saved: { path: stored.path, contentType: stored.contentType ?? contentType, fileName, bytes: f.bytes.length } };
      }
    } catch (e) {
      return { ok: false, reason: e?.tooLarge ? "too_large" : "failed", name };
    }
  }
  if (!isAllowedAttachmentUrl(a.url)) return { ok: false, reason: "failed", name };
  try {
    const signals = [AbortSignal.timeout(3e4), ...signal ? [signal] : []];
    const res = await fetch(a.url, { signal: AbortSignal.any(signals), redirect: "error" });
    if (!res.ok || !res.body) return { ok: false, reason: "failed", name };
    if (Number(res.headers.get("content-length") || 0) > maxBytes) return { ok: false, reason: "too_large", name };
    const chunks = [];
    let total = 0;
    for await (const chunk of res.body) {
      total += chunk.length;
      if (total > maxBytes) return { ok: false, reason: "too_large", name };
      chunks.push(Buffer.from(chunk));
    }
    const contentType = a.mime || res.headers.get("content-type")?.split(";")[0].trim() || void 0;
    const fileName = safeName(a.name ?? fallback, contentType);
    const stored = await saveMediaBuffer(Buffer.concat(chunks), contentType, "inbound", maxBytes, fileName);
    const file = stored.path;
    return { ok: true, saved: { path: file, contentType: stored.contentType ?? contentType, fileName, bytes: total } };
  } catch {
    return { ok: false, reason: "failed", name };
  }
}
const MESSAGE_LIMITS = { files: 20, bytes: 100 * 1024 * 1024, ms: 12e4 };
async function downloadAll(items, maxBytes, signal, limits = MESSAGE_LIMITS) {
  const got = [], problems = [];
  const all = AbortSignal.any([AbortSignal.timeout(limits.ms), ...signal ? [signal] : []]);
  let left = limits.bytes, skipped = Math.max(0, items.length - limits.files);
  for (const a of items.slice(0, limits.files)) {
    if (all.aborted || left <= 0) {
      skipped++;
      continue;
    }
    const cap = Math.min(maxBytes, left);
    const r = await downloadAttachment(a, cap, all);
    if (r.ok) {
      got.push({ a, saved: r.saved });
      left -= r.saved.bytes;
      continue;
    }
    if (r.reason === "too_large" && cap < maxBytes) {
      skipped++;
      left = 0;
      continue;
    }
    problems.push(r.reason === "too_large" ? `${r.name} is over ${Math.round(maxBytes / 1048576)} MB` : `${r.name} could not be downloaded`);
  }
  if (skipped && !signal?.aborted) problems.push(`${skipped} more file${skipped > 1 ? "s" : ""}: that's too much for one message, so please send ${skipped > 1 ? "them" : "it"} separately`);
  return { got, problems };
}
function ownStateDir() {
  return path.join(process.env.OPENCLAW_STATE_DIR ?? path.join(os.homedir(), ".openclaw"), "bluechatbox");
}
function readLocalFile(p) {
  const real = fs.realpathSync(p);
  const own = (() => {
    try {
      return fs.realpathSync(ownStateDir());
    } catch {
      return ownStateDir();
    }
  })();
  if (real === own || real.startsWith(own + path.sep)) throw new Error("That file can't be sent.");
  p = real;
  const st = fs.statSync(p);
  if (!st.isFile()) throw new Error(`${p} is not a file`);
  if (st.size > MAX_OUT_BYTES) throw new Error(`File is ${(st.size / 1048576).toFixed(1)} MB; BlueChatBox accepts up to 10 MB per file`);
  return { data: fs.readFileSync(p).toString("base64"), filename: path.basename(p), mime: MIME_BY_EXT[path.extname(p).toLowerCase()] };
}
function placeText(m) {
  const loc = m?.location ?? m?.payload?.location;
  const lat = Number(loc?.lat), lng = Number(loc?.lng);
  if (!loc || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return "";
  const what = m?.meeting_point ?? m?.payload?.meeting_point ? "Meeting point" : "Location";
  const place = [loc.name, loc.address].filter((x) => typeof x === "string" && x.trim()).join(", ");
  const a = lat.toFixed(6), b = lng.toFixed(6);
  return `[${what}: ${a}, ${b}${place ? ` (${place})` : ""}, map: https://www.openstreetmap.org/?mlat=${a}&mlon=${b}#map=17/${a}/${b}]`;
}
export {
  DEFAULT_MAX_IN_MB,
  MAX_OUT_BYTES,
  MESSAGE_LIMITS,
  downloadAll,
  downloadAttachment,
  isAllowedAttachmentUrl,
  parseAttachments,
  placeText,
  readLocalFile
};
