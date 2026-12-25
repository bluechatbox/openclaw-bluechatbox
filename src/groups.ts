// Groups: the agent in BlueChatBox group chats (rules: BlueChatBox's "agents in groups", 11 Dec 2026).
//
// - Each group is its own OpenClaw session (never the owner's direct chat), so the owner's private
//   chats don't reach it.
// - The agent answers only when addressed: mentioned by @username or name, or replied to.
// - Only the owner's messages can make it act. For anyone else, every tool call first goes through
//   BlueChatBox's ask_owner: the owner gets a card in their own chat with the agent. Allowed → the call
//   runs. Declined → blocked. Pending → blocked for now; when the owner answers, the agent is told in
//   that group and carries on (a retried call then finds the request already allowed).
// - This file keeps who started each group run, does the tool check (registered as OpenClaw's
//   before_tool_call hook) and turns the owner's answers into notes for the agent.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BcbClient } from "./client.js";

// Waiting requests are kept on disk too, so the owner's answer (or the request running out) still reaches
// the agent after the gateway restarts. A request lasts an hour on the server; older entries are dropped.
const pendingFile = () => path.join(process.env.OPENCLAW_STATE_DIR ?? path.join(os.homedir(), ".openclaw"), "bluechatbox", "group-requests.json");
const PENDING_MAX_AGE = 3 * 3600_000;
function loadPending() {
  try {
    const raw = JSON.parse(fs.readFileSync(pendingFile(), "utf8")) as Record<string, Pending>;
    for (const [id, p] of Object.entries(raw)) if (p && Date.now() - (p.at ?? 0) < PENDING_MAX_AGE) state.pending.set(id, p);
  } catch {}
}
function savePending() {
  try {
    const p = pendingFile();
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(state.pending)), { mode: 0o600 });
    fs.renameSync(tmp, p);
  } catch (e: any) { state.log?.(`bluechatbox groups: couldn't save waiting requests: ${e?.message ?? e}`); }
}

export type Requester = { chatId: string; userId: string; name: string; fromOwner: boolean };

type Pending = { chatId: string; requester: Requester; tool: string; summary: string; args: string; at: number };
type Decision = { chat_id: string; id: string; content: string; requester: Requester };

const state = {
  client: undefined as BcbClient | undefined,
  // Per OpenClaw session key: who started the run now going on there. A run made of several queued
  // messages counts as the owner's only if every one of them was the owner's.
  runs: new Map<string, Requester>(),
  pending: new Map<string, Pending>(),        // ask_owner request id → what it was for
  // "Allow once" from the owner: the agent's next try of that exact call (same tool, same arguments) for
  // that person goes through without asking again (the server keeps no rule for a one-time yes, so asking
  // again would make a new request). Any change to the arguments needs a new OK.
  allowOnce: new Map<string, number>(),        // chat|requester|tool|args digest → expiry
  decisions: [] as Decision[],                  // owner's answers waiting to reach the agent
  me: { userId: "", username: "", name: "" },
  sentByChat: new Map<string, Set<string>>(),   // ids of the agent's own group messages (to spot replies to it)
  seenByChat: new Map<string, Set<string>>(),   // ids of other people's group messages the agent has had
  groupSessions: new Map<string, string>(),     // OpenClaw session key → group chat id
  log: undefined as undefined | ((s: string) => void),
};

export function setup(client: BcbClient, me: { userId?: string; username?: string; name?: string }, log?: (s: string) => void) {
  state.client = client;
  state.me = { userId: me.userId ?? "", username: (me.username ?? "").replace(/^@/, ""), name: me.name ?? "" };
  state.log = log;
  loadPending();
}
export const isGroup = (m: any) => m?.chat_kind === "group";

/** Remember a message the agent sent in a group, so a reply to it counts as addressing the agent. */
export function noteSent(chatId: string, messageId?: string) {
  if (!messageId) return;
  const s = state.sentByChat.get(chatId) ?? new Set<string>();
  s.add(String(messageId)); if (s.size > 500) s.delete(s.values().next().value as string);
  state.sentByChat.set(chatId, s);
}

/** Remember a group message the agent received, so it can react to it there (and only there). */
export function noteSeen(chatId: string, messageId?: string) {
  if (!messageId) return;
  const s = state.seenByChat.get(chatId) ?? new Set<string>();
  s.add(String(messageId)); if (s.size > 1000) s.delete(s.values().next().value as string);
  state.seenByChat.set(chatId, s);
}
/** Whether a message is one the agent itself sent in this group. */
export function sentHere(chatId: string, messageId: string): boolean {
  return !!state.sentByChat.get(chatId)?.has(messageId);
}
/** Whether a chat is a group the agent has been talking in. */
export function knownGroup(chatId: string): boolean {
  return state.sentByChat.has(chatId) || state.seenByChat.has(chatId) || [...state.groupSessions.values()].includes(chatId);
}

/** Whether a message is one of this group's (seen or sent by the agent here). */
export function inGroup(chatId: string, messageId: string): boolean {
  return !!(state.seenByChat.get(chatId)?.has(messageId) || state.sentByChat.get(chatId)?.has(messageId));
}
/** The group chat an OpenClaw session belongs to, if it is a BlueChatBox group session. */
export function groupChatOf(sessionKey?: string): string | undefined {
  if (!sessionKey) return undefined;
  const k = String(sessionKey);
  return state.runs.get(k)?.chatId ?? state.groupSessions.get(k) ?? /:bluechatbox:group:([^:]+)$/i.exec(k)?.[1];
}
/** Whether this session is now running a group turn someone other than the owner started. */
export function nonOwnerSession(sessionKey?: string): boolean {
  const r = sessionKey ? state.runs.get(String(sessionKey)) : undefined;
  return !!r && !r.fromOwner;
}

/** Whether a group message is for the agent: an @mention or its name, or a reply to one of its messages. */
export function addressed(m: any, text: string): boolean {
  const t = text.toLowerCase();
  const u = state.me.username.toLowerCase(), n = state.me.name.toLowerCase().trim();
  if (u && t.includes(`@${u}`)) return true;
  if (n && new RegExp(`(^|[^\\p{L}\\p{N}])@?${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\p{L}\\p{N}]|$)`, "iu").test(text)) return true;
  if (Array.isArray(m?.mentions) && m.mentions.some((x: any) => String(x?.user_id ?? x) === state.me.userId)) return true;
  const replyTo = String(m?.reply_to ?? m?.reply_to_id ?? "");
  if (replyTo && state.sentByChat.get(String(m.chat_id))?.has(replyTo)) return true;
  return false;
}


/** Called when a group message is dispatched to the agent: records who the run is for. */
export function startRun(sessionKey: string | undefined, r: Requester) {
  if (!sessionKey) return;
  state.groupSessions.set(sessionKey, r.chatId);
  const cur = state.runs.get(sessionKey);
  // A queued follow-up joins the current run: it stays the owner's only if both are, and the
  // requester shown to the owner is the non-owner one.
  state.runs.set(sessionKey, cur && cur.chatId === r.chatId && r.fromOwner ? cur : r);
}
export function endRun(sessionKey: string | undefined) { if (sessionKey) state.runs.delete(sessionKey); }

// Hints for ask_owner, from OpenClaw's tool kind when it gives one, else from the tool's name.
function hints(toolName: string, toolKind?: string): { read_only: boolean; destructive: boolean; open_world: boolean } {
  const k = String(toolKind ?? "").toLowerCase(), n = toolName.toLowerCase();
  const has = (...w: string[]) => w.some(x => k.includes(x) || n.includes(x));
  if (has("exec", "shell", "bash", "process", "runtime", "spawn", "terminal", "code_execution", "apply_patch")) return { read_only: false, destructive: true, open_world: false };
  if (has("web_search", "web_fetch", "search", "fetch", "browse", "http", "url")) return { read_only: true, destructive: false, open_world: true };
  if (has("delete", "remove", "rm", "trash")) return { read_only: false, destructive: true, open_world: false };
  if (has("write", "edit", "patch", "create", "update", "move", "rename")) return { read_only: false, destructive: false, open_world: false };
  if (has("read", "list", "get", "view", "glob", "grep", "find", "ls")) return { read_only: true, destructive: false, open_world: false };
  if (has("message", "send", "email", "post", "browser", "click", "type", "cron", "schedule")) return { read_only: false, destructive: false, open_world: true };
  return { read_only: false, destructive: false, open_world: false };
}

// A digest of a tool call's arguments, the same whatever order their keys come in.
function canon(v: any): any {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])]));
  return v;
}
export function argsDigest(params: any): string {
  return crypto.createHash("sha256").update(JSON.stringify(canon(params ?? {}))).digest("hex");
}

/** Whether someone other than the owner started a group run now going on in this chat. */
export function nonOwnerTurnIn(chatId: string): boolean {
  for (const r of state.runs.values()) if (r.chatId === chatId && !r.fromOwner) return true;
  return false;
}
/** Whether a file from this computer may go into a group: only on the owner's word, known for certain. That is
 *  the group run the owner started, or the owner's private session naming the group. A send with nobody known
 *  behind it (a scheduled job, something OpenClaw does after a run ended) doesn't count. */
export function ownerFileTurn(chatId: string, sessionKey: string | undefined, isOwnerSession: (key: string) => boolean): boolean {
  if (!sessionKey || nonOwnerTurnIn(chatId)) return false;
  const run = state.runs.get(String(sessionKey));
  if (run) return run.fromOwner;
  return !groupChatOf(sessionKey) && isOwnerSession(String(sessionKey));
}
/** Whether any group run now going on was started by someone other than the owner. */
export function anyNonOwnerTurn(): boolean {
  for (const r of state.runs.values()) if (!r.fromOwner) return true;
  return false;
}

// Message-tool fields that attach a file: sending one is never just talking.
const MEDIA_KEYS = ["media", "mediaUrl", "mediaUrls", "mediaPath", "filePath", "path", "file", "files", "buffer", "attachment", "attachments", "url"];
const hasMedia = (p: any) => !!p && typeof p === "object" && MEDIA_KEYS.some(k => p[k] !== undefined && p[k] !== null && p[k] !== "");

// What the owner sees: the tool and every argument (sorted), never one picked field. BlueChatBox's card
// takes up to 300 characters, so a longer call says plainly how much is cut.
export function summarize(toolName: string, params: any, max = 300): string {
  const p = params && typeof params === "object" ? canon(params) : {};
  const full = Object.keys(p).length ? `${toolName} ${JSON.stringify(p)}` : toolName;
  if (full.length <= max) return full;
  const cut = max - 30;
  return `${full.slice(0, cut)}… (+${full.length - cut} more characters)`;
}

// Tools that only talk inside the conversation (replying, reacting) need no asking: chatting does not.
const CHAT_ONLY = new Set(["message", "react", "bluechatbox_react", "bluechatbox_choices"]);
// The plugin's own tools that work on the owner's private chats and profile: never for someone else.
const OWNER_ONLY = new Set(["bluechatbox_search", "bluechatbox_edit", "bluechatbox_set_about", "bluechatbox_set_avatar", "bluechatbox_new_chat", "bluechatbox_report_issue"]);
// OpenClaw's tool loader: it only fetches a tool's description so the model can call it, and the real
// call that follows is checked. Asking the owner about it would mean two cards for one request.
const NOT_AN_ACTION = new Set(["tool_search"]);

/** OpenClaw's before_tool_call hook. Returns a block for a non-owner group turn the owner hasn't allowed. */
export async function gate(event: any, ctx: any): Promise<{ block: true; blockReason: string } | undefined> {
  const run = ctx?.sessionKey ? state.runs.get(String(ctx.sessionKey)) : undefined;
  const tool = String(event?.toolName ?? "");
  // Waiting for one person's answer would hold up everyone else in the group, so a question there is an ordinary reply.
  if (tool === "ask_user" && (run || groupChatOf(ctx?.sessionKey)))
    return { block: true, blockReason: "Don't wait for an answer in a group. Ask your question in your reply, with the choices in it; their answer comes as a new message." };
  if (!run) {
    // A group session with no message behind it (a scheduled job, a follow-up OpenClaw starts on its own):
    // nobody's request to check, so only talking in that group goes through.
    const g = groupChatOf(ctx?.sessionKey);
    if (!g || NOT_AN_ACTION.has(tool) || isTalk(tool, event?.params, g)) return undefined;
    return { block: true, blockReason: `In this group you only use ${tool || "tools"} when someone asks you in a message there. Ask your owner first if you think it's needed.` };
  }
  if (run.fromOwner) {
    // A group holds other people's words, so even the owner's own request is confirmed on their card
    // (owner-only, with the full call) before a tool runs, unless they turned that off on the agent's page.
    if (NOT_AN_ACTION.has(tool) || isTalk(tool, event?.params, run.chatId)) return undefined;
    return ask(run, tool, event, ctx, true);
  }
  if (!tool) return { block: true, blockReason: "Only your owner can make you use tools in this group." };
  if (NOT_AN_ACTION.has(tool)) return undefined;
  if (OWNER_ONLY.has(tool)) return { block: true, blockReason: `${tool} only works for your owner. Tell ${run.name} you can't do that for them.` };
  // A reaction is just talking only when it lands on a message in this group.
  if (tool === "bluechatbox_react" || tool === "react") {
    const mid = String(event?.params?.message_id ?? event?.params?.messageId ?? "");
    if (!mid || inGroup(run.chatId, mid)) return undefined;
    return { block: true, blockReason: "You can only react to messages in this group here." };
  }
  if (CHAT_ONLY.has(tool) && (tool !== "message" || (isReplyHere(event?.params, run.chatId) && !hasMedia(event?.params)))) return undefined;
  return ask(run, tool, event, ctx, false);
}

const MAX_DETAILS = 4000;   // BlueChatBox keeps up to 4,000 characters of the full call for the card's "Show details"

/** Ask the owner on their card (owner-only; the group never sees the call). confirm: the owner's own request.
 *  An OK covers exactly this call (tool + digest of every argument), once. */
async function ask(run: Requester, tool: string, event: any, ctx: any, confirm: boolean): Promise<{ block: true; blockReason: string } | undefined> {
  const who = confirm ? "your owner" : run.name;
  const c = state.client;
  if (!c) return { block: true, blockReason: `You can't check with your owner right now, so don't use ${tool || "tools"} here now.` };
  const args = argsDigest(event?.params);
  const onceKey = `${run.chatId}|${run.userId}|${tool}|${args}`;
  const once = state.allowOnce.get(onceKey);
  if (once) {
    state.allowOnce.delete(onceKey);
    if (once > Date.now()) return undefined;   // used up by this call
  }
  const details = summarize(tool, event?.params, Number.MAX_SAFE_INTEGER);
  // The owner must be able to see the whole call before approving it: a call too long to show isn't asked about.
  if (details.length > MAX_DETAILS)
    return { block: true, blockReason: `That ${tool} call is too long for your owner to review in full on their approval card, so it can't run here. ${confirm ? "Suggest they ask you in their private chat with you instead." : `Tell ${run.name} you can't do that.`}` };
  const summary = summarize(tool, event?.params);
  let r: any;
  try {
    r = await c.call("ask_owner", { chat_id: run.chatId, requester_id: run.userId, tool, summary, details, ...(confirm ? { confirm: true } : {}), ...hints(tool, event?.toolKind ?? ctx?.toolKind) });
  } catch (e: any) {
    state.log?.(`bluechatbox groups: ask_owner failed: ${e?.message ?? e}`);
    return { block: true, blockReason: `You couldn't check with your owner, so you can't use ${tool} ${confirm ? "here" : `for ${run.name}`} now. Tell ${confirm ? "them" : run.name} you can't do that right now.` };
  }
  const decision = String(r?.decision ?? "");
  // An older server ignores confirm and answers "owner": with no card to confirm on, don't run it here.
  if (confirm && decision === "allowed" && r?.reason === "owner")
    return { block: true, blockReason: `In a group you need your owner's confirmation before using ${tool}, and it can't be asked for right now. Suggest they ask you in their private chat with you.` };
  if (decision === "allowed") return undefined;
  if (decision === "pending" && r?.request_id) {
    state.pending.set(String(r.request_id), { chatId: run.chatId, requester: run, tool, summary, args, at: Date.now() });
    savePending();
    return { block: true, blockReason: confirm
      ? `Your owner confirms each tool you use in a group: they've got a card for "${summary}" (only they see it). Tell them briefly you're waiting for their OK on the card. Don't try again until you're told their answer; then make exactly the same call (any change needs a new OK).`
      : `Your owner has to OK this first: you've asked them (they got a request for "${summary}"). Tell ${run.name} you've asked your owner and will do it once they agree. Don't try this tool again until you're told their answer, and then make exactly the same call: any change needs a new OK.` };
  }
  return { block: true, blockReason: `Your owner doesn't allow ${tool} for ${who}${r?.reason ? ` (${r.reason})` : ""}. Tell ${confirm ? "them" : `${run.name} politely`} that you can't do that.` };
}

// The message tool replying in the same group is just talking; sending anywhere else is not.
// Every field that picks where a message goes must be empty or name this group exactly.
export const normTarget = (v: unknown): string =>
  typeof v === "string" ? v.trim().replace(/^bluechatbox:/i, "").replace(/^group:/i, "").trim().toLowerCase()
  : typeof v === "number" ? String(v) : "";
const DEST_KEYS = ["target", "to", "chatId", "chat_id", "channelId", "threadId", "messageThreadId", "thread_id", "conversationId"];
// Just talking in this group: replying, reacting to its messages.
function isTalk(tool: string, params: any, chatId: string): boolean {
  if (tool === "bluechatbox_react" || tool === "react") { const mid = String(params?.message_id ?? params?.messageId ?? ""); return !mid || inGroup(chatId, mid); }
  return CHAT_ONLY.has(tool) && (tool !== "message" || (isReplyHere(params, chatId) && !hasMedia(params)));
}
function isReplyHere(params: any, chatId: string): boolean {
  const p = params ?? {};
  const action = String(p.action ?? "send");
  if (!["send", "reply", "react"].includes(action)) return false;
  if (p.channel && String(p.channel).toLowerCase() !== "bluechatbox") return false;
  const here = chatId.toLowerCase();
  const fields = [...DEST_KEYS.map(k => p[k]), p.payload?.threadId].map(normTarget).filter(Boolean);
  return fields.every(f => f === here);
}

/** The owner answered (action.decided) or the request ran out (action.expired): queue a note for the agent. */
export function onEvent(ev: any): boolean {
  const kind = String(ev?.type ?? "");
  if (kind !== "action.decided" && kind !== "action.expired") return false;
  const id = String(ev?.request_id ?? "");
  const p = state.pending.get(id);
  if (!p) return true;
  state.pending.delete(id);
  savePending();
  if (kind === "action.decided" && ev?.decision === "allowed" && p.args) state.allowOnce.set(`${p.chatId}|${p.requester.userId}|${p.tool}|${p.args}`, Date.now() + 15 * 60_000);
  const who = p.requester.name || "them";
  const content = kind === "action.expired" && p.requester.fromOwner
    ? `[Your owner didn't confirm ${p.tool} ("${p.summary}") in time, so it ran out. Don't make that call unless they ask again.]`
    : kind === "action.expired"
    ? `[Your owner didn't get to your request about ${p.tool} ("${p.summary}") for ${who} in time, so it ran out. Tell ${who} your owner didn't get to it, so you couldn't do it.]`
    : ev?.decision === "allowed"
      ? (p.requester.fromOwner
        ? `[Your owner confirmed ${p.tool} ("${p.summary}") on their card. Make exactly that call now; anything different needs a new OK.]`
        : `[Your owner allowed ${p.tool} ("${p.summary}") for ${who}. Go ahead now with exactly the call you asked about; anything different needs a new OK.]`)
      : (p.requester.fromOwner
        ? `[Your owner declined ${p.tool} ("${p.summary}") on their card. Don't make that call.]`
        : `[Your owner didn't allow ${p.tool} ("${p.summary}") for ${who}. Tell ${who} politely you can't do that for them.]`);
  state.decisions.push({ chat_id: p.chatId, id: `decision-${id}`, content, requester: p.requester });
  return true;
}

/** Owner answers waiting to be passed to the agent, as messages for the poll loop (taken once). */
export function takeDecisions(): Decision[] { return state.decisions.splice(0); }

/** BlueChatBox's limits for agents in groups (agent_rate_limited, agent_paused): don't retry in a loop. */
export function isLimitError(e: any): boolean { return /agent_rate_limited|agent_paused/.test(String(e?.message ?? e)); }

// For tests.
export const _state = state;
