import { createChatChannelPlugin, createChannelPluginBase } from "openclaw/plugin-sdk/channel-core";
import { dispatchInboundDirectDm, buildChannelInboundEventContext, toInboundMediaFacts } from "openclaw/plugin-sdk/channel-inbound";
import * as inboundSdk from "openclaw/plugin-sdk/channel-inbound";
import * as routingSdk from "openclaw/plugin-sdk/routing";
import * as outboundSdk from "openclaw/plugin-sdk/channel-outbound";
import * as payloadSdk from "openclaw/plugin-sdk/reply-payload";
import * as systemEventSdk from "openclaw/plugin-sdk/system-event-runtime";
import { parseAttachments, downloadAttachment, readLocalFile, DEFAULT_MAX_IN_MB } from "./media.js";
import { BcbClient, loadCreds, saveCreds } from "./client.js";
import { lastInbound } from "./tools.js";
import { bluechatboxActions } from "./actions.js";
import { renderMessagePresentationFallbackText } from "openclaw/plugin-sdk/interactive-runtime";

const ID = "bluechatbox";

type Account = { accountId: string | null; configured: boolean; enabled: boolean };

function section(cfg: any) { return cfg?.channels?.[ID] ?? {}; }

// Extract messages from whatever shape wait_for_messages returns.
function extractMessages(r: any): any[] {
  if (Array.isArray(r)) return r;
  if (Array.isArray(r?.messages)) return r.messages;
  return [];
}

// BlueChatBox accepts at most 4000 characters per message. Longer replies are split, at a paragraph,
// line or space where possible, and sent in order.
const MAX_MSG = 3900;
export function splitText(text: string, max = MAX_MSG): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n\n", max);
    if (cut < max * 0.5) cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(" ", max);
    if (cut < max * 0.5) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

// send_message with reply_to; if BlueChatBox says the replied-to message isn't in this chat, send it plain.
async function sendOne(c: BcbClient, chatId: string, content: string, replyTo?: string, signal?: AbortSignal, buttons?: Btn[], streaming = false) {
  // streaming: more edits follow, so BlueChatBox holds the notification until the streaming_done edit.
  const extra: any = { ...(buttons?.length ? { buttons } : {}), ...(streaming ? { streaming: true } : {}) };
  try {
    return await c.call("send_message", { chat_id: chatId, content, ...(replyTo ? { reply_to: replyTo } : {}), ...extra }, signal);
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    if (replyTo && /isn't in this chat|not in this chat|reply/i.test(msg)) {
      return await c.call("send_message", { chat_id: chatId, content, ...extra }, signal);
    }
    if ((buttons?.length && /button/i.test(msg)) || (streaming && /streaming/i.test(msg))) {
      return await c.call("send_message", { chat_id: chatId, content, ...(replyTo ? { reply_to: replyTo } : {}) }, signal); // older server
    }
    throw e;
  }
}
// BlueChatBox draws lists from lines starting with "• ". Models often write "- " or "* ": convert those
// (outside code blocks) so lists show as bullets.
export function bcbBullets(text: string): string {
  let inCode = false;
  return text.split("\n").map(line => {
    if (/^\s*```/.test(line)) { inCode = !inCode; return line; }
    if (inCode) return line;
    return line.replace(/^(\s*)[-*] (?=\S)/, "$1• ");
  }).join("\n");
}

// BlueChatBox shows "typing…" while an agent works. Calls go out one at a time, in order, so a late
// "typing on" can never land after the "typing off" that ends a reply.
// What the agent is doing, shown beside the typing dots ("Searching the web…"). Up to 40 characters.
export function toolStatus(name?: string): string | undefined {
  const n = String(name ?? "").toLowerCase();
  if (!n || /bluechatbox|^message$|react|send_message|todo|clarify|ask_?user/.test(n)) return undefined;
  if (/web_?search|search_?web|^search$|google|brave|tavily|perplexity/.test(n)) return "Searching the web";
  if (/fetch|browser|browse|navigate|web_extract|scrape|crawl|url/.test(n)) return "Reading a web page";
  if (/image_gen|generate_image|imagine|dall|draw/.test(n)) return "Making an image";
  if (/vision|image|screenshot|ocr/.test(n)) return "Looking at the image";
  if (/python|execute_code|code_exec|repl|notebook/.test(n)) return "Running code";
  if (/bash|shell|exec|terminal|command|process|run/.test(n)) return "Running a command";
  if (/edit|patch|apply/.test(n)) return "Editing a file";
  if (/write|create_file/.test(n)) return "Writing a file";
  if (/read|grep|glob|search_files|find|list|ls|file/.test(n)) return "Reading files";
  if (/memory|recall|remember|note/.test(n)) return "Checking its notes";
  if (/task|delegate|spawn|subagent|agent/.test(n)) return "Handing off a task";
  if (/calendar|event|schedule|cron/.test(n)) return "Checking the calendar";
  if (/mail|email|gmail/.test(n)) return "Checking email";
  return "Working on it";
}

class Typing {
  private chain: Promise<unknown> = Promise.resolve();
  private quietUntil = 0;
  status: string | undefined;
  constructor(private c: BcbClient, private chatId: string) {}
  set(on: boolean, signal?: AbortSignal) {
    dbg("typing", on, Date.now() < this.quietUntil ? "quiet" : "");
    if (on && Date.now() < this.quietUntil) return this.chain;
    this.chain = this.chain.then(async () => {
      if (on && Date.now() < this.quietUntil) return;
      const status = on ? this.status : undefined;
      try { await this.c.call("set_typing", { chat_id: this.chatId, typing: on, ...(status ? { status } : {}) }, signal); } catch {}
    });
    return this.chain;
  }
  // The reply is done: clear typing, and don't let a late refresh bring it back for a while.
  done() { this.quietUntil = Date.now() + 20000; this.status = undefined; return this.set(false); }
  reset() { this.quietUntil = 0; this.status = undefined; }
  // A tool started: show what the agent is doing, even right after a streamed bubble.
  activity(status: string | undefined, signal?: AbortSignal) {
    if (!status) return this.chain;
    this.quietUntil = 0; this.status = status;
    return this.set(true, signal);
  }
}

// Buttons: OpenClaw approvals, slash commands and question choices become BlueChatBox quick-reply
// buttons. A tap sends the same text the person would type, so OpenClaw's text path resolves it.
type Btn = { label: string; reply: string };
function cut(s: string, n: number) { s = s.replace(/\s+/g, " ").trim(); return s.length <= n ? s : s.slice(0, n - 1).trimEnd() + "…"; }
function buttonReply(b: any): string | undefined {
  const a = b?.action;
  if (!a) return typeof b?.value === "string" && b.value.startsWith("/") ? b.value : undefined;
  if (a.type === "command" && typeof a.command === "string") return a.command.startsWith("/") ? a.command : `/${a.command}`;
  if (a.type === "approval" && a.approvalId && a.decision) return `/approve ${a.approvalId} ${a.decision}`;
  if (a.type === "question" && "optionValue" in a && b.label) return String(b.label);
  // A callback button sends its label back as the person's reply, which the agent reads as their choice.
  if (a.type === "callback" && b.label) return String(b.label);
  return undefined;
}
export function presentationButtons(out: any): Btn[] | undefined {
  const ready = out?.channelData?.bluechatbox?.buttons;   // already rendered by renderPresentation
  if (Array.isArray(ready) && ready.length) return ready.slice(0, 6);
  const blocks: any[] = out?.presentation?.blocks ?? [];
  const btns: Btn[] = [];
  for (const blk of blocks) {
    if (blk?.type !== "buttons") continue;
    for (const b of blk.buttons ?? []) {
      const reply = buttonReply(b);
      if (reply && b.label) btns.push({ label: cut(String(b.label), 40), reply: reply.slice(0, 200) });
    }
  }
  return btns.length ? btns.slice(0, 6) : undefined;
}
// Notifications and older apps show only the text, so any choice the text doesn't already mention is
// added as a short list (slash commands with the command, so they can be typed).
export function withChoices(text: string, buttons?: Btn[]): string {
  if (!buttons?.length) return text;
  const hay = text.toLowerCase();
  const missing = buttons.filter(b => {
    const label = b.label.replace(/…$/, "").toLowerCase().trim();
    return !(label && hay.includes(label)) && !hay.includes(b.reply.toLowerCase());
  });
  if (!missing.length) return text;
  const lines = missing.map(b => b.reply.startsWith("/") ? `• ${b.label}: ${b.reply}` : `• ${b.label}`);
  return `${text.trimEnd()}\n\n${lines.join("\n")}`;
}
function presentationText(out: any): string {
  const text = String(out?.text ?? "");
  // The buttons show natively, so the fallback (which lists them as text) is only for an empty message.
  if (!out?.presentation || text.trim()) return text;
  try { return renderMessagePresentationFallbackText({ presentation: out.presentation, text }) || text; } catch { return text; }
}
// Like the SDK's dispatchInboundDirectDm, but also passes onPartialReply so a reply can stream into one
// growing message. Falls back to dispatchInboundDirectDm when this OpenClaw lacks any of the pieces.
async function dispatchDm(e: any) {
  const I: any = inboundSdk, R: any = routingSdk, O: any = outboundSdk, P: any = payloadSdk;
  const ok = typeof I.dispatchChannelInboundTurn === "function" && typeof I.createChannelInboundEnvelopeBuilderAsync === "function"
    && typeof R.resolveAgentRoute === "function" && typeof O.createChannelMessageReplyPipeline === "function";
  if (!ok || !e.onPartialReply) { const { onPartialReply, ...rest } = e; return await dispatchInboundDirectDm(rest); }
  const route = R.resolveAgentRoute({ cfg: e.cfg, channel: e.channel, accountId: e.accountId, peer: e.peer });
  const body = (await I.createChannelInboundEnvelopeBuilderAsync({ cfg: e.cfg, route }))({ channel: e.channelLabel, from: e.conversationLabel, body: e.rawBody, timestamp: e.timestamp });
  const build = e.channelRuntime?.inbound?.buildContext ?? buildChannelInboundEventContext;
  const ctxPayload = await Promise.resolve(build({
    channel: e.channel, accountId: route.accountId, provider: e.provider, surface: e.surface, messageId: e.messageId, messageIdFull: e.messageId, timestamp: e.timestamp,
    from: e.senderAddress, sender: { id: e.senderId, name: e.conversationLabel },
    conversation: { kind: "direct", id: e.peer.id, routePeer: e.peer, label: e.conversationLabel },
    route: { agentId: route.agentId, accountId: route.accountId, routeSessionKey: route.sessionKey, dispatchSessionKey: route.sessionKey },
    reply: { to: e.recipientAddress, originatingTo: e.senderAddress },
    message: { body, bodyForAgent: e.bodyForAgent ?? e.rawBody, rawBody: e.rawBody, commandBody: e.rawBody },
    access: { commands: { authorized: e.commandAuthorized === true } }, channelIngress: e.channelIngress,
    extra: { NativeDirectUserId: e.peer.id, OriginatingChannel: e.channel },
  }));
  const { onModelSelected, ...pipeline } = O.createChannelMessageReplyPipeline({ cfg: e.cfg, agentId: route.agentId, channel: e.channel, accountId: route.accountId ?? e.accountId });
  const norm = typeof P.normalizeOutboundReplyPayload === "function" ? P.normalizeOutboundReplyPayload : (x: any) => x;
  await I.dispatchChannelInboundTurn({
    cfg: e.cfg, channel: e.channel, accountId: route.accountId ?? e.accountId,
    route: { agentId: route.agentId, sessionKey: route.sessionKey }, ctxPayload, assertAuthority: e.assertAuthority,
    record: { onRecordError: e.onRecordError },
    delivery: { deliver: async (x: any) => await e.deliver(norm(x)), onError: e.onDispatchError },
    replyPipeline: pipeline,
    replyOptions: { onModelSelected, onPartialReply: e.onPartialReply, onAssistantMessageStart: e.onAssistantMessageStart, onAgentRunTerminalOutcome: e.onAgentRunTerminalOutcome, onToolStart: e.onToolStart,
      // Tool starts drive the activity beside the typing dots, even with tool progress messages hidden.
      allowToolLifecycleWhenProgressHidden: true },
  });
}
// Debug trace (BLUECHATBOX_DEBUG=1, or the file ~/.openclaw/bluechatbox/debug exists).
import * as fsDbg from "node:fs"; import * as osDbg from "node:os"; import * as pathDbg from "node:path";
const DBG_ON = process.env.BLUECHATBOX_DEBUG === "1" || fsDbg.existsSync(pathDbg.join(osDbg.homedir(), ".openclaw", "bluechatbox", "debug"));
export function dbg(...a: any[]) { if (!DBG_ON) return; try { fsDbg.appendFileSync("/tmp/bcb-openclaw-debug.log", `${new Date().toISOString()} ${a.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")}\n`); } catch {} }
const squash = (t: string) => t.replace(/\s+/g, " ").trim();

function messageIdOf(r: any): string | undefined { return r?.message?.id ?? r?.id ?? undefined; }

async function sendWithReply(c: BcbClient, chatId: string, content: string, replyTo?: string, signal?: AbortSignal, buttons?: Btn[], streaming = false) {
  const parts = splitText(bcbBullets(withChoices(content, buttons)));
  let last: any;
  for (let i = 0; i < parts.length; i++) {
    last = await sendOne(c, chatId, parts[i], i === 0 ? replyTo : undefined, signal, i === parts.length - 1 ? buttons : undefined, streaming && parts.length === 1);
  }
  return last;
}

// Send one file (public https URL, or a local path) to the owner chat, with an optional caption.
async function sendOneFile(c: BcbClient, chatId: string, src: string, caption?: string) {
  if (caption) caption = bcbBullets(caption);
  if (caption && caption.length > MAX_MSG) {   // too long for a caption: send the file, then the text
    const r = await sendOneFile(c, chatId, src);
    await sendWithReply(c, chatId, caption);
    return r;
  }
  if (/^https?:/i.test(src)) {
    return await c.call("send_file", { chat_id: chatId, url: src, ...(caption ? { caption } : {}) });
  }
  const f = readLocalFile(src.replace(/^file:\/\//, ""));
  return await c.call("send_file", { chat_id: chatId, data_base64: f.data, filename: f.filename, ...(f.mime ? { mime_type: f.mime } : {}), ...(caption ? { caption } : {}) });
}

// Everything attached to an outgoing reply, as a flat list.
function payloadMedia(out: any): string[] {
  const list = [...(Array.isArray(out?.mediaUrls) ? out.mediaUrls : []), ...(out?.mediaUrl ? [out.mediaUrl] : [])];
  return [...new Set(list.filter((u: any) => typeof u === "string" && u))];
}

const basePlugin = createChatChannelPlugin<Account, any, any, 2>({
  base: createChannelPluginBase({
    id: ID,
    config: {
      listAccountIds: () => ["default"],
      resolveAccount: (cfg: any) => ({ accountId: "default", configured: !!loadCreds()?.ownerChatId, enabled: section(cfg).enabled !== false }),
      inspectAccount: (cfg: any) => ({ enabled: section(cfg).enabled !== false, configured: !!loadCreds()?.ownerChatId, tokenStatus: loadCreds() ? "available" : "missing" }),
    },
    setup: {
      applyAccountConfig: ({ cfg, input }: any) => ({ ...cfg, channels: { ...cfg.channels, [ID]: { ...section(cfg), ...input, enabled: true } } }),
    },
  } as any),

  // The owner is the only person who can DM an agent on BlueChatBox, so DMs are pre-authorised.
  security: { dm: { channelKey: ID, resolvePolicy: () => "open", resolveAllowFrom: () => ["*"], defaultPolicy: "open" } } as any,

  outbound: {
    base: {
      // Buttons render natively as quick replies (up to 6, labels up to 40 characters).
      presentationCapabilities: { supported: true, buttons: true, limits: { actions: { maxActions: 6, maxLabelLength: 40 } } },
      // A message with buttons (or anything structured) that the agent sends with its message tool.
      // OpenClaw's message tool: turn button blocks into BlueChatBox quick replies. Without this, OpenClaw
      // flattens buttons into a text list.
      renderPresentation: ({ payload, presentation }: any) => {
        const buttons = presentationButtons({ presentation });
        if (!buttons) return null;
        const rest = { ...presentation, blocks: (presentation?.blocks ?? []).filter((b: any) => b?.type !== "buttons") };
        let text = String(payload?.text ?? "").trim();
        if (!text && rest.blocks.length) { try { text = renderMessagePresentationFallbackText({ presentation: rest }) ?? ""; } catch {} }
        if (!text) text = presentation?.title ?? "Choose one:";
        return { ...payload, text, channelData: { ...(payload?.channelData ?? {}), bluechatbox: { buttons } } };
      },
      sendPayload: async (ctx: any) => {
        dbg("sendPayload", { text: String(ctx?.payload?.text ?? "").slice(0, 80), presentation: ctx?.payload?.presentation, interactive: ctx?.payload?.interactive });
        const creds = loadCreds(); if (!creds?.ownerChatId) throw new Error("BlueChatBox is not connected yet");
        const c = new BcbClient(creds);
        const out = ctx.payload ?? {};
        const buttons = presentationButtons(out);
        const text = presentationText(out);
        const files = payloadMedia(out);
        let r: any;
        for (let i = 0; i < files.length; i++) r = await sendOneFile(c, creds.ownerChatId, files[i], i === 0 && !buttons && text.trim() ? text : undefined);
        if (text.trim() && (buttons || !files.length)) r = await sendWithReply(c, creds.ownerChatId, text, ctx.replyToId ?? out.replyToId, undefined, buttons);
        return { channel: ID, messageId: String(messageIdOf(r) ?? Date.now()) };
      },
    },
    attachedResults: {
      channel: ID,
      sendText: async (params: any) => {
        const pb = presentationButtons(params?.payload ?? params);
        if (pb) { const creds0 = loadCreds(); if (creds0?.ownerChatId) { const r0 = await sendWithReply(new BcbClient(creds0), creds0.ownerChatId, params.text, params.replyToId, undefined, pb); return { messageId: String(messageIdOf(r0) ?? Date.now()) }; } }
        dbg("sendText", { keys: Object.keys(params ?? {}), text: String(params?.text ?? "").slice(0, 80), payload: params?.payload ? { keys: Object.keys(params.payload), presentation: params.payload.presentation } : undefined });
        const creds = loadCreds(); if (!creds?.ownerChatId) throw new Error("BlueChatBox is not connected yet. Run: openclaw bluechatbox connect");
        const c = new BcbClient(creds);
        const r = await sendWithReply(c, creds.ownerChatId, params.text, params.replyToId);
        return { messageId: String(r?.message?.id ?? r?.id ?? Date.now()) };
      },
      sendMedia: async (params: any) => {
        const creds = loadCreds(); if (!creds?.ownerChatId) throw new Error("BlueChatBox is not connected yet");
        const c = new BcbClient(creds);
        const src = params.filePath ?? params.mediaPath ?? params.path ?? params.mediaUrl ?? params.url;
        if (!src) throw new Error("BlueChatBox sendMedia got no file or URL");
        const r: any = await sendOneFile(c, creds.ownerChatId, String(src), params.text || params.caption || undefined);
        return { messageId: String(r?.message?.id ?? r?.id ?? Date.now()) };
      },
    },
  } as any,

} as any);

export const bluechatboxPlugin: any = {
  ...basePlugin,
  // blockStreaming: with streaming on, a reply arrives in blocks; the plugin grows one message from them.
  capabilities: { ...(basePlugin as any).capabilities, blockStreaming: true },
  // The shared `message` tool's actions on this chat: read, search, edit, delete, pin, polls.
  actions: bluechatboxActions,
  // Tells the agent it can send buttons here.
  agentPrompt: {
    ...(basePlugin as any).agentPrompt,
    messageToolCapabilities: () => ["inlineButtons"],
    messageToolHints: () => [
      "BlueChatBox has one chat, with your owner. For read, delete, pin, unpin, list-pins and poll, leave the target empty: they always act on this chat.",
      "To search the chat use the bluechatbox_search tool; to change one of your messages use bluechatbox_edit. Use messageId for delete/pin (ids come from read or search). You can edit or delete only your own messages, within 10 minutes of sending.",
    ],
  },
  streaming: { blockStreamingCoalesceDefaults: { minChars: 200, idleMs: 1500 } },
  meta: { ...(basePlugin as any).meta, label: "BlueChatBox", selectionLabel: "BlueChatBox", docsPath: "/channels/bluechatbox", blurb: "Chat with your OpenClaw agent from the BlueChatBox app on iPhone, Android, Mac and web." },
  // BlueChatBox has exactly one chat per agent: the owner's. Any target the agent names means that chat.
  messaging: {
    inferTargetChatType: () => "direct",
    targetResolver: {
      hint: "BlueChatBox has one chat, with your owner. Send to the owner chat; any target name works.",
      looksLikeId: () => true,
      resolveTarget: async () => {
        const c = loadCreds();
        if (!c?.ownerChatId) return null;
        return { to: c.ownerChatId, kind: "user", display: c.ownerName ?? "owner", source: "normalized" };
      },
    },
  },
  gateway: {
    apiVersion: 2,
    startAccount: async (ctx: any) => {
      const creds = loadCreds();
      if (!creds?.ownerChatId) throw new Error("BlueChatBox not connected. Run: openclaw bluechatbox connect");
      const client = new BcbClient(creds);
      const signal: AbortSignal = ctx.abortSignal;
      const seen = new Set<string>();
      const cfgMb = Number(ctx.cfg?.agents?.defaults?.mediaMaxMb);
      const maxIn = (cfgMb > 0 ? cfgMb : DEFAULT_MAX_IN_MB) * 1024 * 1024;
      let after: Record<string, number> = {};
      let backoff = 1000;
      const typing = new Typing(client, creds.ownerChatId);
      const noteReaction = async (x: any) => {
        const user = x?.user ?? {};
        if (x?.chat_id !== creds.ownerChatId || !x?.message_id || !x?.emoji || user.is_agent) return;
        if (creds.ownerUserId && String(user.user_id ?? "") !== creds.ownerUserId) return;
        const S: any = systemEventSdk, R: any = routingSdk;
        if (typeof S.enqueueRoutedSystemEvent !== "function" || typeof R.resolveAgentRoute !== "function") return;
        let excerpt = "", own = true;
        try {
          const rr: any = await client.call("read_messages", { chat_id: creds.ownerChatId, limit: 100 }, signal);
          const found = extractMessages(rr).find((y: any) => String(y.id) === String(x.message_id));
          if (found) {
            own = !!found.is_ai;
            const body = parseAttachments(String(found.content ?? "")).text.replace(/\s+/g, " ").trim();
            excerpt = body ? (body.length > 160 ? body.slice(0, 160) + "…" : body) : "a photo or file";
          }
        } catch {}
        const who = user.name ?? creds.ownerName ?? "Your owner";
        const what = `${own ? "your" : "their"} message${excerpt ? ` "${excerpt}"` : ""}`;
        const text = x.action === "removed"
          ? `BlueChatBox reaction removed: ${who} took back ${x.emoji} on ${what}`
          : `BlueChatBox reaction added: ${who} reacted ${x.emoji} to ${what}`;
        const route = R.resolveAgentRoute({ cfg: ctx.cfg, channel: ID, accountId: "default", peer: { kind: "direct", id: creds.ownerChatId } });
        S.enqueueRoutedSystemEvent(text, { agentId: route.agentId, sessionKey: route.sessionKey },
          { contextKey: `bluechatbox:reaction:${x.action}:${x.message_id}:${x.emoji}` });
        dbg("reaction", text);
      };
      ctx.log?.info?.(`bluechatbox: listening as ${creds.agentName}`);
      // First poll without cursor would replay history; prime cursors by reading once with timeout 0.
      if (creds.cursors && Object.keys(creds.cursors).length) {
        after = { ...creds.cursors }; // resume where we left off; never re-answer handled messages
      } else try {
        const prime = extractMessages(await client.call("wait_for_messages", { timeout_seconds: 1 }, signal));
        for (const m of prime) { after[m.chat_id] = Math.max(after[m.chat_id] ?? 0, m.seq ?? 0); }
        creds.cursors = { ...after }; saveCreds(creds);
      } catch { /* ignore */ }

      (async () => {
        while (!signal.aborted) {
          try {
            const r = await client.call("wait_for_messages", {
              after_seq_by_chat: after, timeout_seconds: 25, include_reactions: true,
              ...(typeof creds.reactionsAfter === "number" ? { reactions_after: creds.reactionsAfter } : {}),
            }, signal);
            backoff = 1000;
            // Reactions reach the agent as quiet notes on its next turn, the way OpenClaw handles Telegram's.
            for (const x of (r as any)?.reactions ?? []) { try { await noteReaction(x); } catch (e: any) { ctx.log?.warn?.(`bluechatbox reaction: ${e?.message ?? e}`); } }
            if (typeof (r as any)?.reactions_after === "number" && (r as any).reactions_after !== creds.reactionsAfter) {
              creds.reactionsAfter = (r as any).reactions_after; try { saveCreds(creds); } catch {}
            }
            for (const m of extractMessages(r)) {
              // Move past this message in memory now, but save that to disk only once it's handled: if the
              // gateway stops or crashes while answering, the message is answered after the restart.
              if (m.chat_id) after[m.chat_id] = Math.max(after[m.chat_id] ?? 0, m.seq ?? 0);
              const id = String(m.id ?? m.message_id ?? `${m.chat_id}:${m.seq}`);
              try {
              if (seen.has(id)) continue; seen.add(id); if (seen.size > 2000) seen.clear();
              if (m.chat_id !== creds.ownerChatId) continue;           // owner DM only
              if (m.id ?? m.message_id) lastInbound.id = String(m.id ?? m.message_id);
              const sid = String(m.sender?.user_id ?? m.user_id ?? m.sender_id ?? "");
              if (creds.ownerUserId && sid && sid !== creds.ownerUserId) continue; // pinned owner
              if (!sid && creds.ownerUserId) continue;                   // unknown sender: never trust
              if (m.sender?.is_agent || m.is_mine || m.from_self) continue; // ignore our own echoes and other agents
              const raw = String(m.content ?? m.text ?? "");
              const { text, items } = parseAttachments(raw);
              if (!text && items.length === 0) continue;
              const inputs: any[] = [];
              const problems: string[] = [];
              for (const a of items) {
                const r = await downloadAttachment(a, maxIn, signal);
                if (r.ok) inputs.push({ path: r.saved.path, contentType: r.saved.contentType, fileName: r.saved.fileName, width: a.width, height: a.height, messageId: String(m.id ?? "") || undefined });
                else problems.push(r.reason === "too_large" ? `${r.name} is over ${Math.round(maxIn / 1048576)} MB` : `${r.name} could not be downloaded`);
              }
              if (problems.length) {
                try { await client.call("send_message", { chat_id: creds.ownerChatId, content: `I couldn't open: ${problems.join("; ")}.`, reply_to: id }); } catch {}
              }
              if (!text && inputs.length === 0) continue;
              const owner = sid || "owner";
              // A message that crashed the gateway twice is skipped, so one bad message can't stop the agent for good.
              const tries = creds.inflight?.id === id ? (creds.inflight.tries ?? 0) + 1 : 1;
              if (tries > 2) {
                ctx.log?.warn?.(`bluechatbox: skipping message ${id} after ${tries - 1} failed attempts`);
                try { await client.call("send_message", { chat_id: creds.ownerChatId, content: "Sorry, I couldn't answer that message. Please send it again or rephrase it.", reply_to: id }); } catch {}
                continue;
              }
              creds.inflight = { id, tries }; try { saveCreds(creds); } catch {}
              // When your owner replies to a message, tell the agent which one (BlueChatBox sends only its id).
              let quote = "";
              const replyId = m.reply_to ?? m.reply_to_id ?? m.payload?.reply_to;
              if (replyId) {
                try {
                  const rr: any = await client.call("read_messages", { chat_id: creds.ownerChatId, limit: 100 }, signal);
                  const found = extractMessages(rr).find((x: any) => String(x.id) === String(replyId));
                  if (found) {
                    const body = parseAttachments(String(found.content ?? "")).text.replace(/\s+/g, " ").trim();
                    const what = body ? (body.length > 300 ? body.slice(0, 300) + "…" : body) : "a photo or file";
                    quote = `[Replying to ${found.author ?? "an earlier message"}: "${what}"]\n`;
                  }
                } catch {}
              }
              // Show "typing…" for as long as the agent is working (refreshed, capped at 3 minutes).
              typing.reset();
              await typing.set(true, signal);
              const typingStarted = Date.now();
              const typingTimer = setInterval(() => { if (Date.now() - typingStarted < 180000) void typing.set(true, signal); }, 4000);
              // Streaming: when OpenClaw sends a reply in blocks, grow one message instead of sending several.
              const stream = { id: undefined as string | undefined, text: "", edits: 0, at: 0 };
              const finishStream = async () => {
                if (stream.id && stream.edits > 0) {
                  try { await client.call("edit_message", { message_id: stream.id, content: stream.text, streaming_done: true }); } catch {}
                }
                stream.id = undefined; stream.text = ""; stream.edits = 0;
              };
              // Live streaming: OpenClaw's partial replies grow one message (edits at most every 1.5 s).
              const live = { id: undefined as string | undefined, text: "", sent: "", edits: 0, last: 0, timer: null as any, chain: Promise.resolve() as Promise<unknown> };
              const shown: string[] = [];
              const liveFlush = () => {
                live.timer = null;
                live.chain = live.chain.then(async () => {
                  const t = live.text;
                  if (!t.trim() || t === live.sent || t.length > MAX_MSG) return;
                  if (!live.id) { void typing.done(); live.id = messageIdOf(await sendText(t, undefined, true)); }  // the streaming bubble shows its own dots
                  else { await client.call("edit_message", { message_id: live.id, content: t, streaming: true }); live.edits++; }
                  live.sent = t; live.last = Date.now();
                }).catch(() => {});
              };
              // One finish at a time: the run-end signal and the final delivery can arrive together.
              let finishing: Promise<void> | null = null;
              const liveFinish = (finalText?: string): Promise<void> => {
                const next = (finishing ?? Promise.resolve()).then(() => liveFinishNow(finalText));
                const mine = finishing = next.finally(() => { if (finishing === mine) finishing = null; });
                return mine;
              };
              const liveFinishNow = async (finalText?: string) => {
                if (live.timer) { clearTimeout(live.timer); live.timer = null; }
                dbg("live finish: waiting"); await live.chain;
                let rest: string[] = [];
                if (live.id) {
                  let t = finalText ?? live.text;
                  if (t.length > MAX_MSG) { const parts = splitText(t); t = parts[0]; rest = parts.slice(1); }
                  {
                    dbg("live done: sending"); try { await client.call("edit_message", { message_id: live.id, content: t, streaming_done: true }); } catch {} dbg("live done: sent");
                  }
                  shown.push(squash(finalText ?? live.text));
                }
                live.id = undefined; live.text = ""; live.sent = ""; live.edits = 0;
                for (const part of rest) await sendText(part);
              };
              const onPartialReply = async (p: any) => {
                const t = bcbBullets(String(p?.text ?? "")).trimEnd();
                dbg("partial", t.length);
                if (!t.trim()) return;
                // A new assistant message (after a tool call, say) starts its own bubble.
                if (live.text && !t.startsWith(live.text.slice(0, 40))) await liveFinish();
                live.text = t;
                if (!live.timer) live.timer = setTimeout(liveFlush, live.id ? Math.max(0, 1500 - (Date.now() - live.last)) : 400);
              };
              let replied = false;
              const sendText = async (t: string, buttons?: Btn[], streaming = false) => {
                const target = replied ? undefined : await replyTarget();
                replied = true;
                return await sendWithReply(client, creds.ownerChatId, t, target, undefined, buttons, streaming);
              };
              // Quote the owner's message only when they have written more since; in a 1-1 chat a reply
              // to the latest message needs no quote.
              let replyTargetP: Promise<string | undefined> | null = null;
              const replyTarget = () => replyTargetP ??= (async () => {
                try {
                  const rr: any = await client.call("read_messages", { chat_id: creds.ownerChatId, limit: 20 }, signal);
                  const newer = extractMessages(rr).some((x: any) => (x.seq ?? 0) > (m.seq ?? 0) && !x.is_ai);
                  return newer ? id : undefined;
                } catch { return undefined; }
              })();
              try {
              await dispatchDm({
                onPartialReply,
                onToolStart: (t: any) => { if (!t?.phase || t.phase === "start") { const st = toolStatus(t?.name); dbg("tool", t?.name, st); void typing.activity(st, signal); } },
                onAssistantMessageStart: async () => { dbg("assistant start", { live: !!live.id }); if (live.id) await liveFinish(); },
                // The agent's run is over (OpenClaw may still do follow-up work): settle the reply now.
                onAgentRunTerminalOutcome: (o: string) => { dbg("run outcome", o); void typing.done(); void liveFinish(); },
                channelIngress: "unsupported",
                cfg: ctx.cfg, channel: ID, channelLabel: "BlueChatBox", accountId: "default",
                peer: { kind: "direct", id: creds.ownerChatId }, senderId: creds.ownerChatId,
                senderAddress: `bluechatbox:${creds.ownerChatId}`, recipientAddress: `bluechatbox:${creds.agentName}`,
                conversationLabel: "BlueChatBox owner chat",
                rawBody: text, bodyForAgent: quote + text, messageId: id,
                ...(inputs.length ? { channelRuntime: { inbound: { buildContext: (p: any) => buildChannelInboundEventContext({ ...p, media: toInboundMediaFacts(inputs, { messageId: id }) }) } } } : {}),
                commandAuthorized: true, inboundAccessAuthorized: true,
                assertAuthority: () => signal.throwIfAborted(),
                deliver: async (out: any) => { try { await (async () => {
                  dbg("deliver", { text: String(out?.text ?? "").slice(0, 80), presentation: out?.presentation, interactive: out?.interactive, media: payloadMedia(out).length, live: !!live.id });
                  const buttons = presentationButtons(out);
                  const t = buttons ? presentationText(out) : (out.text ?? "");
                  const files = payloadMedia(out);
                  if (files.length === 0) {
                    const body = bcbBullets(t).trim();
                    if (!body) return;
                    // Let any streamed message settle first, so we know whether this text is already on screen.
                    if (finishing) await finishing;
                    await live.chain;
                    // Already on screen from live streaming: just make the streamed message final.
                    if (live.id && (squash(live.text).includes(squash(body)) || squash(body).startsWith(squash(live.text).slice(0, 40)))) {
                      await liveFinish(squash(body).length >= squash(live.text).length ? body : undefined); return;
                    }
                    if (!buttons && shown.some(x => x.includes(squash(body)))) return;
                    await liveFinish();
                    if (buttons) { await finishStream(); await sendText(body, buttons); return; }
                    // A further block of the same reply, soon after the last one: add it to that message.
                    if (stream.id && Date.now() - stream.at < 60000) {
                      const combined = `${stream.text}\n\n${body}`;
                      if (combined.length <= MAX_MSG) {
                        try {
                          await client.call("edit_message", { message_id: stream.id, content: combined, streaming: true });
                          stream.text = combined; stream.edits++; stream.at = Date.now();
                          return;
                        } catch { /* too old to edit, or an older server: send it as a new message */ }
                      }
                      await finishStream();
                    }
                    if (body.length > MAX_MSG) { await finishStream(); await sendText(body); return; }
                    const r = await sendText(body);
                    stream.id = messageIdOf(r); stream.text = body; stream.edits = 0; stream.at = Date.now();
                    return;
                  }
                  await liveFinish(); await finishStream();
                  const failed: string[] = [];
                  for (let i = 0; i < files.length; i++) {
                    try { await sendOneFile(client, creds.ownerChatId, files[i], i === 0 && t.trim() ? t : undefined); }
                    catch (e: any) { failed.push(`${files[i].split("/").pop()}: ${String(e?.message ?? e).slice(0, 120)}`); }
                  }
                  if (failed.length) await sendText(`${t.trim() ? t + "\n\n" : ""}I couldn't send: ${failed.join("; ")}`);
                })(); } finally { await typing.done(); } // a reply is on screen: stop "typing…" now, not when OpenClaw wraps up the turn
                },
                onRecordError: (e: any) => ctx.log?.error?.(`bluechatbox record failed: ${String(e)}`),
                onDispatchError: (e: any) => ctx.log?.error?.(`bluechatbox dispatch failed: ${String(e)}`),
              } as any);
              } finally { clearInterval(typingTimer); await liveFinish(); await finishStream(); await typing.done(); }
              } finally {
                if (signal.aborted) {
                  // Stopped mid-reply (a gateway restart): leave the cursor on disk where it was so this
                  // message is answered after the restart; a restart doesn't count as a failed try.
                  if (creds.inflight?.id === id) { creds.inflight = { id, tries: Math.max(0, creds.inflight.tries - 1) }; try { saveCreds(creds); } catch {} }
                } else {
                  if (creds.inflight?.id === id) delete creds.inflight;
                  creds.cursors = { ...after }; try { saveCreds(creds); } catch {}
                }
              }
            }
          } catch (e: any) {
            if (signal.aborted) break;
            ctx.log?.warn?.(`bluechatbox poll error: ${e?.message ?? e}`);
            await new Promise(r => setTimeout(r, backoff)); backoff = Math.min(backoff * 2, 60000);
          }
        }
      })();
      await new Promise<void>(res => signal.addEventListener("abort", () => res(), { once: true }));
    },
  }
};
