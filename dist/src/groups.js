import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const pendingFile = () => path.join(process.env.OPENCLAW_STATE_DIR ?? path.join(os.homedir(), ".openclaw"), "bluechatbox", "group-requests.json");
const PENDING_MAX_AGE = 3 * 36e5;
function loadPending() {
  try {
    const raw = JSON.parse(fs.readFileSync(pendingFile(), "utf8"));
    for (const [id, p] of Object.entries(raw)) if (p && Date.now() - (p.at ?? 0) < PENDING_MAX_AGE) state.pending.set(id, p);
  } catch {
  }
}
function savePending() {
  try {
    const p = pendingFile();
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 448 });
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(state.pending)), { mode: 384 });
    fs.renameSync(tmp, p);
  } catch (e) {
    state.log?.(`bluechatbox groups: couldn't save waiting requests: ${e?.message ?? e}`);
  }
}
const state = {
  client: void 0,
  // Per OpenClaw session key: who started the run now going on there. A run made of several queued
  // messages counts as the owner's only if every one of them was the owner's.
  runs: /* @__PURE__ */ new Map(),
  pending: /* @__PURE__ */ new Map(),
  // ask_owner request id → what it was for
  // "Allow once" from the owner: the agent's next try of that exact call (same tool, same arguments) for
  // that person goes through without asking again (the server keeps no rule for a one-time yes, so asking
  // again would make a new request). Any change to the arguments needs a new OK.
  allowOnce: /* @__PURE__ */ new Map(),
  // chat|requester|tool|args digest → expiry
  decisions: [],
  // owner's answers waiting to reach the agent
  me: { userId: "", username: "", name: "" },
  sentByChat: /* @__PURE__ */ new Map(),
  // ids of the agent's own group messages (to spot replies to it)
  seenByChat: /* @__PURE__ */ new Map(),
  // ids of other people's group messages the agent has had
  groupSessions: /* @__PURE__ */ new Map(),
  // OpenClaw session key → group chat id
  log: void 0
};
function setup(client, me, log) {
  state.client = client;
  state.me = { userId: me.userId ?? "", username: (me.username ?? "").replace(/^@/, ""), name: me.name ?? "" };
  state.log = log;
  loadPending();
}
const isGroup = (m) => m?.chat_kind === "group";
function noteSent(chatId, messageId) {
  if (!messageId) return;
  const s = state.sentByChat.get(chatId) ?? /* @__PURE__ */ new Set();
  s.add(String(messageId));
  if (s.size > 500) s.delete(s.values().next().value);
  state.sentByChat.set(chatId, s);
}
function noteSeen(chatId, messageId) {
  if (!messageId) return;
  const s = state.seenByChat.get(chatId) ?? /* @__PURE__ */ new Set();
  s.add(String(messageId));
  if (s.size > 1e3) s.delete(s.values().next().value);
  state.seenByChat.set(chatId, s);
}
function sentHere(chatId, messageId) {
  return !!state.sentByChat.get(chatId)?.has(messageId);
}
function knownGroup(chatId) {
  return state.sentByChat.has(chatId) || state.seenByChat.has(chatId) || [...state.groupSessions.values()].includes(chatId);
}
function inGroup(chatId, messageId) {
  return !!(state.seenByChat.get(chatId)?.has(messageId) || state.sentByChat.get(chatId)?.has(messageId));
}
function groupChatOf(sessionKey) {
  if (!sessionKey) return void 0;
  const k = String(sessionKey);
  return state.runs.get(k)?.chatId ?? state.groupSessions.get(k) ?? /:bluechatbox:group:([^:]+)$/i.exec(k)?.[1];
}
function nonOwnerSession(sessionKey) {
  const r = sessionKey ? state.runs.get(String(sessionKey)) : void 0;
  return !!r && !r.fromOwner;
}
function addressed(m, text) {
  const t = text.toLowerCase();
  const u = state.me.username.toLowerCase(), n = state.me.name.toLowerCase().trim();
  if (u && t.includes(`@${u}`)) return true;
  if (n && new RegExp(`(^|[^\\p{L}\\p{N}])@?${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\p{L}\\p{N}]|$)`, "iu").test(text)) return true;
  if (Array.isArray(m?.mentions) && m.mentions.some((x) => String(x?.user_id ?? x) === state.me.userId)) return true;
  const replyTo = String(m?.reply_to ?? m?.reply_to_id ?? "");
  if (replyTo && state.sentByChat.get(String(m.chat_id))?.has(replyTo)) return true;
  return false;
}
function startRun(sessionKey, r) {
  if (!sessionKey) return;
  state.groupSessions.set(sessionKey, r.chatId);
  const cur = state.runs.get(sessionKey);
  state.runs.set(sessionKey, cur && cur.chatId === r.chatId && r.fromOwner ? cur : r);
}
function endRun(sessionKey) {
  if (sessionKey) state.runs.delete(sessionKey);
}
function hints(toolName, toolKind) {
  const k = String(toolKind ?? "").toLowerCase(), n = toolName.toLowerCase();
  const has = (...w) => w.some((x) => k.includes(x) || n.includes(x));
  if (has("exec", "shell", "bash", "process", "runtime", "spawn", "terminal", "code_execution", "apply_patch")) return { read_only: false, destructive: true, open_world: false };
  if (has("web_search", "web_fetch", "search", "fetch", "browse", "http", "url")) return { read_only: true, destructive: false, open_world: true };
  if (has("delete", "remove", "rm", "trash")) return { read_only: false, destructive: true, open_world: false };
  if (has("write", "edit", "patch", "create", "update", "move", "rename")) return { read_only: false, destructive: false, open_world: false };
  if (has("read", "list", "get", "view", "glob", "grep", "find", "ls")) return { read_only: true, destructive: false, open_world: false };
  if (has("message", "send", "email", "post", "browser", "click", "type", "cron", "schedule")) return { read_only: false, destructive: false, open_world: true };
  return { read_only: false, destructive: false, open_world: false };
}
function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]));
  return v;
}
function argsDigest(params) {
  return crypto.createHash("sha256").update(JSON.stringify(canon(params ?? {}))).digest("hex");
}
function nonOwnerTurnIn(chatId) {
  for (const r of state.runs.values()) if (r.chatId === chatId && !r.fromOwner) return true;
  return false;
}
function ownerFileTurn(chatId, sessionKey, isOwnerSession) {
  if (!sessionKey || nonOwnerTurnIn(chatId)) return false;
  const run = state.runs.get(String(sessionKey));
  if (run) return run.fromOwner;
  return !groupChatOf(sessionKey) && isOwnerSession(String(sessionKey));
}
function anyNonOwnerTurn() {
  for (const r of state.runs.values()) if (!r.fromOwner) return true;
  return false;
}
const MEDIA_KEYS = ["media", "mediaUrl", "mediaUrls", "mediaPath", "filePath", "path", "file", "files", "buffer", "attachment", "attachments", "url"];
const hasMedia = (p) => !!p && typeof p === "object" && MEDIA_KEYS.some((k) => p[k] !== void 0 && p[k] !== null && p[k] !== "");
function summarize(toolName, params, max = 300) {
  const p = params && typeof params === "object" ? canon(params) : {};
  const full = Object.keys(p).length ? `${toolName} ${JSON.stringify(p)}` : toolName;
  if (full.length <= max) return full;
  const cut = max - 30;
  return `${full.slice(0, cut)}\u2026 (+${full.length - cut} more characters)`;
}
const CHAT_ONLY = /* @__PURE__ */ new Set(["message", "react", "bluechatbox_react", "bluechatbox_choices"]);
const OWNER_ONLY = /* @__PURE__ */ new Set(["bluechatbox_search", "bluechatbox_edit", "bluechatbox_set_about", "bluechatbox_set_avatar", "bluechatbox_new_chat", "bluechatbox_report_issue"]);
const NOT_AN_ACTION = /* @__PURE__ */ new Set(["tool_search"]);
async function gate(event, ctx) {
  const run = ctx?.sessionKey ? state.runs.get(String(ctx.sessionKey)) : void 0;
  const tool = String(event?.toolName ?? "");
  if (tool === "ask_user" && (run || groupChatOf(ctx?.sessionKey)))
    return { block: true, blockReason: "Don't wait for an answer in a group. Ask your question in your reply, with the choices in it; their answer comes as a new message." };
  if (!run) {
    const g = groupChatOf(ctx?.sessionKey);
    if (!g || NOT_AN_ACTION.has(tool) || isTalk(tool, event?.params, g)) return void 0;
    return { block: true, blockReason: `In this group you only use ${tool || "tools"} when someone asks you in a message there. Ask your owner first if you think it's needed.` };
  }
  if (run.fromOwner) {
    if (NOT_AN_ACTION.has(tool) || isTalk(tool, event?.params, run.chatId)) return void 0;
    return ask(run, tool, event, ctx, true);
  }
  if (!tool) return { block: true, blockReason: "Only your owner can make you use tools in this group." };
  if (NOT_AN_ACTION.has(tool)) return void 0;
  if (OWNER_ONLY.has(tool)) return { block: true, blockReason: `${tool} only works for your owner. Tell ${run.name} you can't do that for them.` };
  if (tool === "bluechatbox_react" || tool === "react") {
    const mid = String(event?.params?.message_id ?? event?.params?.messageId ?? "");
    if (!mid || inGroup(run.chatId, mid)) return void 0;
    return { block: true, blockReason: "You can only react to messages in this group here." };
  }
  if (CHAT_ONLY.has(tool) && (tool !== "message" || isReplyHere(event?.params, run.chatId) && !hasMedia(event?.params))) return void 0;
  return ask(run, tool, event, ctx, false);
}
const MAX_DETAILS = 4e3;
async function ask(run, tool, event, ctx, confirm) {
  const who = confirm ? "your owner" : run.name;
  const c = state.client;
  if (!c) return { block: true, blockReason: `You can't check with your owner right now, so don't use ${tool || "tools"} here now.` };
  const args = argsDigest(event?.params);
  const onceKey = `${run.chatId}|${run.userId}|${tool}|${args}`;
  const once = state.allowOnce.get(onceKey);
  if (once) {
    state.allowOnce.delete(onceKey);
    if (once > Date.now()) return void 0;
  }
  const details = summarize(tool, event?.params, Number.MAX_SAFE_INTEGER);
  if (details.length > MAX_DETAILS)
    return { block: true, blockReason: `That ${tool} call is too long for your owner to review in full on their approval card, so it can't run here. ${confirm ? "Suggest they ask you in their private chat with you instead." : `Tell ${run.name} you can't do that.`}` };
  const summary = summarize(tool, event?.params);
  let r;
  try {
    r = await c.call("ask_owner", { chat_id: run.chatId, requester_id: run.userId, tool, summary, details, ...confirm ? { confirm: true } : {}, ...hints(tool, event?.toolKind ?? ctx?.toolKind) });
  } catch (e) {
    state.log?.(`bluechatbox groups: ask_owner failed: ${e?.message ?? e}`);
    return { block: true, blockReason: `You couldn't check with your owner, so you can't use ${tool} ${confirm ? "here" : `for ${run.name}`} now. Tell ${confirm ? "them" : run.name} you can't do that right now.` };
  }
  const decision = String(r?.decision ?? "");
  if (confirm && decision === "allowed" && r?.reason === "owner")
    return { block: true, blockReason: `In a group you need your owner's confirmation before using ${tool}, and it can't be asked for right now. Suggest they ask you in their private chat with you.` };
  if (decision === "allowed") return void 0;
  if (decision === "pending" && r?.request_id) {
    state.pending.set(String(r.request_id), { chatId: run.chatId, requester: run, tool, summary, args, at: Date.now() });
    savePending();
    return { block: true, blockReason: confirm ? `Your owner confirms each tool you use in a group: they've got a card for "${summary}" (only they see it). Tell them briefly you're waiting for their OK on the card. Don't try again until you're told their answer; then make exactly the same call (any change needs a new OK).` : `Your owner has to OK this first: you've asked them (they got a request for "${summary}"). Tell ${run.name} you've asked your owner and will do it once they agree. Don't try this tool again until you're told their answer, and then make exactly the same call: any change needs a new OK.` };
  }
  return { block: true, blockReason: `Your owner doesn't allow ${tool} for ${who}${r?.reason ? ` (${r.reason})` : ""}. Tell ${confirm ? "them" : `${run.name} politely`} that you can't do that.` };
}
const normTarget = (v) => typeof v === "string" ? v.trim().replace(/^bluechatbox:/i, "").replace(/^group:/i, "").trim().toLowerCase() : typeof v === "number" ? String(v) : "";
const DEST_KEYS = ["target", "to", "chatId", "chat_id", "channelId", "threadId", "messageThreadId", "thread_id", "conversationId"];
function isTalk(tool, params, chatId) {
  if (tool === "bluechatbox_react" || tool === "react") {
    const mid = String(params?.message_id ?? params?.messageId ?? "");
    return !mid || inGroup(chatId, mid);
  }
  return CHAT_ONLY.has(tool) && (tool !== "message" || isReplyHere(params, chatId) && !hasMedia(params));
}
function isReplyHere(params, chatId) {
  const p = params ?? {};
  const action = String(p.action ?? "send");
  if (!["send", "reply", "react"].includes(action)) return false;
  if (p.channel && String(p.channel).toLowerCase() !== "bluechatbox") return false;
  const here = chatId.toLowerCase();
  const fields = [...DEST_KEYS.map((k) => p[k]), p.payload?.threadId].map(normTarget).filter(Boolean);
  return fields.every((f) => f === here);
}
function onEvent(ev) {
  const kind = String(ev?.type ?? "");
  if (kind !== "action.decided" && kind !== "action.expired") return false;
  const id = String(ev?.request_id ?? "");
  const p = state.pending.get(id);
  if (!p) return true;
  state.pending.delete(id);
  savePending();
  if (kind === "action.decided" && ev?.decision === "allowed" && p.args) state.allowOnce.set(`${p.chatId}|${p.requester.userId}|${p.tool}|${p.args}`, Date.now() + 15 * 6e4);
  const who = p.requester.name || "them";
  const content = kind === "action.expired" && p.requester.fromOwner ? `[Your owner didn't confirm ${p.tool} ("${p.summary}") in time, so it ran out. Don't make that call unless they ask again.]` : kind === "action.expired" ? `[Your owner didn't get to your request about ${p.tool} ("${p.summary}") for ${who} in time, so it ran out. Tell ${who} your owner didn't get to it, so you couldn't do it.]` : ev?.decision === "allowed" ? p.requester.fromOwner ? `[Your owner confirmed ${p.tool} ("${p.summary}") on their card. Make exactly that call now; anything different needs a new OK.]` : `[Your owner allowed ${p.tool} ("${p.summary}") for ${who}. Go ahead now with exactly the call you asked about; anything different needs a new OK.]` : p.requester.fromOwner ? `[Your owner declined ${p.tool} ("${p.summary}") on their card. Don't make that call.]` : `[Your owner didn't allow ${p.tool} ("${p.summary}") for ${who}. Tell ${who} politely you can't do that for them.]`;
  state.decisions.push({ chat_id: p.chatId, id: `decision-${id}`, content, requester: p.requester });
  return true;
}
function takeDecisions() {
  return state.decisions.splice(0);
}
function isLimitError(e) {
  return /agent_rate_limited|agent_paused/.test(String(e?.message ?? e));
}
const _state = state;
export {
  _state,
  addressed,
  anyNonOwnerTurn,
  argsDigest,
  endRun,
  gate,
  groupChatOf,
  inGroup,
  isGroup,
  isLimitError,
  knownGroup,
  nonOwnerSession,
  nonOwnerTurnIn,
  normTarget,
  noteSeen,
  noteSent,
  onEvent,
  ownerFileTurn,
  sentHere,
  setup,
  startRun,
  summarize,
  takeDecisions
};
