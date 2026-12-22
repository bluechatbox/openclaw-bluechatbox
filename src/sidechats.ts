// Side chats: more 1-1 chats between the agent and its owner, each its own OpenClaw session.
// Used only while BlueChatBox's side_chats switch is on (whoami.features); otherwise the plugin keeps
// its single chat, exactly as before.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as routingSdk from "openclaw/plugin-sdk/routing";
import { BcbClient, loadCreds } from "./client.js";

export const ID = "bluechatbox";
const DBG = process.env.BLUECHATBOX_DEBUG === "1" || fs.existsSync(path.join(os.homedir(), ".openclaw", "bluechatbox", "debug"));
const dbg = (...a: any[]) => { if (DBG) try { fs.appendFileSync("/tmp/bcb-openclaw-debug.log", `${new Date().toISOString()} side ${a.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")}\n`); } catch {} };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isChatId = (v: unknown) => typeof v === "string" && UUID.test(v);

type Ask = { title: string; first: string; chat: string; at: number };
type Saved = {
  eventsAfter?: number;
  context: Record<string, string>;   // chat -> context still to give the agent with the next message there
  asks: Record<string, Ask>;         // "start a new chat?" question message id -> what to start
  renamed: string[]; titled: string[]; contextDone: string[];
};

// One shared state for the gateway process (the channel loop and the agent tools).
export const side = {
  on: false,
  newChats: "off" as "off" | "ask" | "allowed" | string,
  chats: new Map<string, any>(),
  mainChatId: "",
  runtime: undefined as any,          // api.runtime, from registerFull
  jobsForce: true,
  saved: null as Saved | null,
};

const savePath = () => path.join(process.env.OPENCLAW_STATE_DIR ?? path.join(os.homedir(), ".openclaw"), "bluechatbox", "side-chats.json");
export function saved(): Saved {
  if (side.saved) return side.saved;
  let s: any = {};
  try { s = JSON.parse(fs.readFileSync(savePath(), "utf8")) ?? {}; } catch {}
  side.saved = {
    eventsAfter: typeof s.eventsAfter === "number" ? s.eventsAfter : undefined,
    context: s.context && typeof s.context === "object" ? s.context : {},
    asks: s.asks && typeof s.asks === "object" ? s.asks : {},
    renamed: Array.isArray(s.renamed) ? s.renamed : [],
    titled: Array.isArray(s.titled) ? s.titled : [],
    contextDone: Array.isArray(s.contextDone) ? s.contextDone : [],
  };
  return side.saved;
}
export function persist() {
  const s = saved();
  for (const k of ["renamed", "titled", "contextDone"] as const) if (s[k].length > 300) s[k] = s[k].slice(-200);
  try {
    fs.mkdirSync(path.dirname(savePath()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(savePath(), JSON.stringify(s, null, 2), { mode: 0o600 });
  } catch {}
}

export function cut(s: string, n: number) { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.length <= n ? s : s.slice(0, n - 1).trimEnd() + "…"; }

export function isOwnerChat(chatId?: string) {
  if (!chatId) return false;
  return chatId === side.mainChatId || (side.on && side.chats.has(chatId));
}
export function isSideChat(chatId?: string) {
  return !!chatId && chatId !== side.mainChatId && side.on && side.chats.has(chatId);
}
export function chatTitle(chatId: string): string {
  const c = side.chats.get(chatId);
  return String(c?.title ?? "").trim() || "New chat";
}

// The chat a send goes to: the owner chat named by the thread or the target, else the main chat.
export function resolveChat(...candidates: unknown[]): string {
  for (const v of candidates) {
    const id = typeof v === "string" ? v.replace(/^bluechatbox:/i, "").trim() : typeof v === "number" ? String(v) : "";
    if (id && isOwnerChat(id)) return id;
  }
  return side.mainChatId || loadCreds()?.ownerChatId || "";
}

// The session of a side chat: the owner chat's session with the chat as its thread (like a Telegram topic).
export function threadSessionKey(baseSessionKey: string, chatId: string): string {
  const R: any = routingSdk;
  if (typeof R.resolveThreadSessionKeys === "function") {
    try { return R.resolveThreadSessionKeys({ baseSessionKey, threadId: chatId, parentSessionKey: baseSessionKey }).sessionKey; } catch {}
  }
  return `${baseSessionKey}:thread:${chatId.toLowerCase()}`;
}
export function chatFromSessionKey(sessionKey?: string): string | undefined {
  const m = /:thread:([0-9a-f-]{36})$/i.exec(String(sessionKey ?? ""));
  return m && isOwnerChat(m[1]) ? m[1] : undefined;
}
/** Whether a session is the owner's private conversation: their main chat's, or one of their side chats'. */
export function isOwnerSession(cfg: any, sessionKey: string): boolean {
  if (!side.mainChatId) return false;
  const main = sessionKeyFor(cfg, side.mainChatId).sessionKey?.toLowerCase();
  const key = sessionKey.toLowerCase();
  if (!main) return false;
  return key === main || (!!chatFromSessionKey(key) && key.replace(/:thread:[0-9a-f-]{36}$/, "") === main);
}
export function sessionKeyFor(cfg: any, chatId: string): { agentId?: string; sessionKey?: string } {
  const R: any = routingSdk;
  if (typeof R.resolveAgentRoute !== "function") return {};
  const route = R.resolveAgentRoute({ cfg, channel: ID, accountId: "default", peer: { kind: "direct", id: side.mainChatId } });
  return { agentId: route.agentId, sessionKey: chatId !== side.mainChatId ? threadSessionKey(route.sessionKey, chatId) : route.sessionKey };
}

export async function refreshChats(client: BcbClient, signal?: AbortSignal) {
  let r: any;
  try { r = await client.call("list_owner_chats", {}, signal); } catch { return; }
  if (r?.side_chats_enabled === false) side.on = false;
  side.newChats = String(r?.new_chats ?? "off");
  const chats = new Map<string, any>();
  for (const c of r?.chats ?? []) if (c?.chat_id) chats.set(String(c.chat_id), c);
  side.chats = chats;
  const s = saved();
  for (const [id, c] of chats) await noteBranch(id, c?.branched_from);
  for (const id of Object.keys(s.context)) if (!chats.has(id)) delete s.context[id];
  persist();
}

// "Continue in new chat": the agent gets the quoted message as the new chat's context.
// In an encrypted chat with the owner, the quote BlueChatBox's server sends with a branched chat isn't used:
// the channel sets these so the original message is read and decrypted on this computer instead.
export const branchHooks: { sealed: () => Promise<boolean>; quote: (b: any) => Promise<string | undefined> } = {
  sealed: async () => false, quote: async () => undefined,
};
export async function noteBranch(chatId: string, b: any) {
  const s = saved();
  if (!b || typeof b !== "object" || s.contextDone.includes(chatId) || s.context[chatId]) return;
  let quote = cut(String(b.quote ?? ""), 800);
  let who = String(b.author ?? "").trim().slice(0, 40);
  let sealed = true;
  try { sealed = await branchHooks.sealed(); } catch {}
  if (sealed) { who = ""; try { quote = cut(String((await branchHooks.quote(b)) ?? ""), 800); } catch { quote = ""; } }
  if (!quote || s.context[chatId]) return;
  s.context[chatId] = `[New chat, continued from this message${who ? ` by ${who}` : ""} in another chat with your owner: "${quote}"]`;
}
export function takeContext(chatId: string): string | undefined {
  const s = saved();
  const c = s.context[chatId];
  if (!c) return undefined;
  delete s.context[chatId]; s.contextDone.push(chatId); persist();
  return c;
}
export function needsTitle(chatId: string) {
  const c = side.chats.get(chatId); const s = saved();
  return !!(side.on && c && !c.is_main && !String(c.title ?? "").trim() && !s.renamed.includes(chatId) && !s.titled.includes(chatId));
}

// A title from the owner's first message: its opening words, cut at a word.
export function titleFrom(text: string): string | undefined {
  let t = String(text ?? "").replace(/\[[^\]]*\]\([^)]*\)/g, " ").replace(/[*_~`#>]/g, "").replace(/\s+/g, " ").trim();
  t = t.replace(/^(hey|hi|hello|ok|okay|so|please|can you|could you|would you|i want to|i need to|help me)\b[\s,!:]*/i, "");
  t = t.replace(/^(hey|hi|hello|please|can you|could you|help me)\b[\s,!:]*/i, "").replace(/[?.!]+$/, "");
  if (!t) return undefined;
  if (t.length > 40) { t = t.slice(0, 40); const sp = t.lastIndexOf(" "); if (sp > 20) t = t.slice(0, sp); t = t.replace(/[,;:\s]+$/, "") + "…"; }
  return t.charAt(0).toUpperCase() + t.slice(1);
}
// A title from the agent's own model (OpenClaw's llm runtime), when this OpenClaw offers it.
async function titleFromModel(text: string, quote: string): Promise<string | undefined> {
  const llm = side.runtime?.llm;
  if (typeof llm?.complete !== "function" || !String(text ?? "").trim()) { dbg("title model: no llm runtime"); return undefined; }
  try {
    const prompt = `Write a short title (2 to 6 words) for a chat that starts with the message below. Reply with the title only: no quotes, no trailing punctuation, in the message's language.\n\n${quote ? `It continues from: "${cut(quote, 400)}"\n\n` : ""}Message: "${cut(text, 600)}"`;
    const r: any = await Promise.race([
      llm.complete({ messages: [{ role: "user", content: prompt }], maxTokens: 30, purpose: "Title a new BlueChatBox chat" }),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 20000)),
    ]);
    const t = String(r?.text ?? "").split("\n")[0].replace(/^["'“”*#\s]+|["'“”*.\s]+$/g, "").trim();
    return t && t.length <= 60 ? t : t ? cut(t, 60) : undefined;
  } catch (e: any) { dbg("title model:", String(e?.message ?? e)); return undefined; }
}
export async function autoTitle(client: BcbClient, chatId: string, text: string) {
  const s = saved();
  if (s.titled.includes(chatId)) return;
  s.titled.push(chatId); persist();
  const b = side.chats.get(chatId)?.branched_from;
  const quote = String(b?.quote ?? "");
  const title = (await titleFromModel(text, quote)) ?? titleFrom(text) ?? titleFrom(quote);
  const c = side.chats.get(chatId);
  if (!title || !c || s.renamed.includes(chatId) || String(c.title ?? "").trim()) return;
  try { await client.call("set_chat_title", { chat_id: chatId, title: title.slice(0, 60) }); c.title = title; } catch {}
}

export function newTaskId(): string { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36); }

// A short task name for a long reply's card ("Compare travel strollers"), from the agent's model when allowed.
export async function taskTitle(text: string): Promise<string | undefined> {
  const llm = side.runtime?.llm;
  if (typeof llm?.complete !== "function" || !String(text ?? "").trim()) return undefined;
  try {
    const prompt = `Name the task this message asks for in 2 to 6 words, starting with a verb (for example "Compare travel strollers"). Reply with the name only: no quotes, no trailing punctuation, in the message's language.\n\nMessage: "${cut(text, 600)}"`;
    const r: any = await Promise.race([
      llm.complete({ messages: [{ role: "user", content: prompt }], maxTokens: 24, purpose: "Name a BlueChatBox task card" }),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 10000)),
    ]);
    const t = String(r?.text ?? "").split("\n")[0].replace(/^["'“”*#\s]+|["'“”*.\s]+$/g, "").trim();
    return t ? cut(t, 60) : undefined;
  } catch { return undefined; }
}

// The agent wants a chat of its own for a topic: start it, or first ask the owner with buttons.
export async function startSideChat(client: BcbClient, fromChat: string, title: string, first: string, question?: string, send?: (chat: string, text: string, buttons: any[]) => Promise<string | undefined>) {
  if (!side.on) return { success: false, error: "Side chats aren't available for this BlueChatBox account yet." };
  title = cut(title, 60); first = String(first ?? "").trim();
  if (!title || !first) return { success: false, error: "title and first_message are required" };
  if (side.newChats === "off") return { success: false, error: "Your owner has turned off chats started by you. Carry on in this chat." };
  if (side.newChats === "allowed") return await createSideChat(client, title, first);
  const ask = cut(question || `Shall I move this to a new chat, "${title}"?`, 500);
  const buttons = [{ label: "Move", reply: "Move" }, { label: "Stay here", reply: "Stay here" }];
  let mid: string | undefined;
  if (send) mid = await send(fromChat, ask, buttons);
  else { const r: any = await client.call("send_message", { chat_id: fromChat, content: ask, buttons }); mid = r?.message?.id ?? r?.id; }
  if (!mid) return { success: false, error: "Could not ask your owner" };
  const s = saved(); const now = Date.now();
  for (const [k, v] of Object.entries(s.asks)) if (now - (v?.at ?? 0) > 86400000) delete s.asks[k];
  s.asks[String(mid)] = { title, first: first.slice(0, 3900), chat: fromChat, at: now };
  persist();
  return { success: true, status: "asked", message: "Your owner got Move / Stay here buttons with your question. If they tap Move, the new chat starts with your first_message and you'll be told. Don't repeat the question or mention the buttons: reply NO_REPLY unless you have something else to say." };
}
export async function createSideChat(client: BcbClient, title: string, first: string, approval?: string) {
  let r: any;
  try { r = await client.call("new_chat", { title, first_message: first.slice(0, 3900), ...(approval ? { approval_message_id: approval } : {}) }); }
  catch (e: any) {
    const msg = String(e?.message ?? e);
    if (/ask first/i.test(msg)) side.newChats = "ask";
    return { success: false, error: msg.slice(0, 300) };
  }
  const id = String(r?.chat_id ?? "");
  if (!id) return { success: false, error: "BlueChatBox did not return the new chat" };
  side.chats.set(id, { chat_id: id, is_main: false, title, created_by: "agent" });
  const s = saved();
  s.titled.push(id);
  s.context[id] = `[You started this chat, "${title}", from another chat with your owner, and opened it with: "${cut(first, 800)}"]`;
  persist();
  return { success: true, status: "started", chat_id: id, message: `Started "${title}" with your first message. Continue the topic there.` };
}
// The owner tapped Move or Stay here: returns what the agent is told.
export async function answerAsk(client: BcbClient, m: any, askId: string): Promise<string> {
  const s = saved();
  const ask = s.asks[askId]; delete s.asks[askId]; persist();
  const tapped = String(m?.content ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  const yes = typeof m?.button_index === "number" ? m.button_index === 0 : tapped === "move";
  if (!yes) return `[Your owner tapped "Stay here": keep going in this chat.]`;
  const title = ask?.title ?? "New chat";
  const res: any = await createSideChat(client, title, ask?.first ?? "", askId);
  if (res.success) return `[Your owner tapped Move: the new chat "${title}" is started and your first message is there. Continue the topic there. Here, reply NO_REPLY unless something else needs saying.]`;
  return `[Your owner tapped Move, but the new chat couldn't be started: ${res.error}. Tell them in one short line and carry on here.]`;
}

// ---------------------------------------------------------------------------
// Scheduled jobs (OpenClaw cron jobs that deliver to BlueChatBox)
// ---------------------------------------------------------------------------

// Read-only: the plugin never changes cron jobs itself (OpenClaw gives community plugins no cron access);
// changes the owner taps in BlueChatBox are made by the agent with its own cron tool.
async function listCronJobs(): Promise<any[] | null> {
  try {
    const m: any = await import("openclaw/plugin-sdk/cron-store-runtime");
    const store = await m.loadCronStore(typeof m.resolveCronStorePathAsync === "function" ? await m.resolveCronStorePathAsync() : undefined);
    const jobs = Array.isArray(store) ? store : store?.jobs;
    if (Array.isArray(jobs)) return jobs;
  } catch (e: any) { dbg("cron store:", String(e?.message ?? e)); }
  return null;
}
function jobChat(j: any): string | undefined {
  const d = j?.delivery ?? {};
  if (String(d.channel ?? "").toLowerCase() !== ID || d.mode === "none") return undefined;
  const thread = String(d.threadId ?? "").trim();
  const to = String(d.to ?? "").replace(/^bluechatbox:/i, "").trim();
  if (isChatId(thread)) return thread;
  if (isChatId(to)) return to;
  return side.mainChatId;
}
function scheduleText(j: any): string {
  const s = j?.schedule ?? {};
  if (s.kind === "cron" && s.expr) return `${s.expr}${s.tz ? ` (${s.tz})` : ""}`;
  if (s.kind === "every" && s.everyMs) { const m = Math.round(s.everyMs / 60000); return m % 60 === 0 ? `every ${m / 60}h` : `every ${m} min`; }
  if (s.kind === "at" && (s.at || s.atMs)) return `once at ${s.at ?? new Date(s.atMs).toISOString()}`;
  return typeof j?.schedule === "string" ? j.schedule : "Scheduled";
}
// The agent manages a cron job from the conversation that made it (OpenClaw scopes a chat's cron tool to
// its own jobs), so only jobs made from a BlueChatBox chat are listed: those are the ones it can pause,
// resume or delete when the owner taps a button.
function ownerSessionKey(j: any): string { return String(j?.owner?.sessionKey ?? j?.sessionKey ?? ""); }
// The chat whose session made the job, even if that chat has since been deleted (its session key is what
// lets the agent change the job).
export function jobOwnerChat(j: any): string {
  const m = /:thread:([0-9a-f-]{36})$/i.exec(ownerSessionKey(j));
  return m ? m[1] : side.mainChatId;
}
// A job the owner may act on from BlueChatBox: one this plugin lists (it delivers to BlueChatBox and was
// made from an agent conversation). Any other id in an event is ignored.
export async function findListedJob(jobId: string): Promise<any | undefined> {
  const j = (await listCronJobs())?.find((x: any) => String(x?.id) === jobId);
  return j && jobChat(j) && ownerSessionKey(j) ? j : undefined;
}
export async function collectJobs(): Promise<any[] | null> {
  const all = await listCronJobs();
  if (!all) return null;
  const out: any[] = [];
  for (const j of all) {
    const chat = jobChat(j);
    if (!chat || !j?.id || !ownerSessionKey(j)) continue;
    const paused = j.enabled === false;
    const next = j?.state?.nextRunAtMs;
    out.push({
      job_id: String(j.id), title: cut(j.name || j.payload?.message || "Scheduled job", 200), schedule: cut(scheduleText(j), 200), paused,
      ...(!paused && typeof next === "number" ? { next_run_at: new Date(next).toISOString() } : {}),
      ...(chat !== side.mainChatId && isChatId(chat) ? { chat_id: chat } : {}),
    });
  }
  return out.slice(0, 200);
}

export async function jobsInChat(chatId: string): Promise<any[]> {
  const all = await listCronJobs();
  return (all ?? []).filter((j: any) => j?.enabled !== false && jobChat(j) === chatId && ownerSessionKey(j));
}
