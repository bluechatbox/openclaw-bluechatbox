import { createChatChannelPlugin, createChannelPluginBase } from "openclaw/plugin-sdk/channel-core";
import { dispatchInboundDirectDm, buildChannelInboundEventContext, toInboundMediaFacts } from "openclaw/plugin-sdk/channel-inbound";
import { parseAttachments, downloadAttachment, readLocalFile, DEFAULT_MAX_IN_MB } from "./media.js";
import { BcbClient, loadCreds, saveCreds } from "./client.js";
import { lastInbound } from "./tools.js";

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
async function sendOne(c: BcbClient, chatId: string, content: string, replyTo?: string, signal?: AbortSignal) {
  try {
    return await c.call("send_message", { chat_id: chatId, content, ...(replyTo ? { reply_to: replyTo } : {}) }, signal);
  } catch (e: any) {
    if (replyTo && /isn't in this chat|not in this chat|reply/i.test(String(e?.message ?? e))) {
      return await c.call("send_message", { chat_id: chatId, content }, signal);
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

async function sendWithReply(c: BcbClient, chatId: string, content: string, replyTo?: string, signal?: AbortSignal) {
  const parts = splitText(bcbBullets(content));
  let last: any;
  for (let i = 0; i < parts.length; i++) last = await sendOne(c, chatId, parts[i], i === 0 ? replyTo : undefined, signal);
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
    attachedResults: {
      channel: ID,
      sendText: async (params: any) => {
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
      ctx.log?.info?.(`bluechatbox: listening as ${creds.agentName}`);
      // First poll without cursor would replay history; prime cursors by reading once with timeout 0.
      if (creds.cursors && Object.keys(creds.cursors).length) {
        after = { ...creds.cursors }; // resume where we left off; never re-answer handled messages
      } else try {
        const prime = extractMessages(await client.call("wait_for_messages", { timeout_seconds: 0 }, signal));
        for (const m of prime) { after[m.chat_id] = Math.max(after[m.chat_id] ?? 0, m.seq ?? 0); }
        creds.cursors = { ...after }; saveCreds(creds);
      } catch { /* ignore */ }

      (async () => {
        while (!signal.aborted) {
          try {
            const r = await client.call("wait_for_messages", { after_seq_by_chat: after, timeout_seconds: 25 }, signal);
            backoff = 1000;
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
              const setTyping = async (on: boolean) => { try { await client.call("set_typing", { chat_id: creds.ownerChatId, typing: on }, signal); } catch {} };
              await setTyping(true);
              const typingStarted = Date.now();
              const typingTimer = setInterval(() => { if (Date.now() - typingStarted < 180000) void setTyping(true); }, 4000);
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
              await dispatchInboundDirectDm({
                channelIngress: "unsupported",
                cfg: ctx.cfg, channel: ID, channelLabel: "BlueChatBox", accountId: "default",
                peer: { kind: "direct", id: creds.ownerChatId }, senderId: creds.ownerChatId,
                senderAddress: `bluechatbox:${creds.ownerChatId}`, recipientAddress: `bluechatbox:${creds.agentName}`,
                conversationLabel: "BlueChatBox owner chat",
                rawBody: text, bodyForAgent: quote + text, messageId: id,
                ...(inputs.length ? { channelRuntime: { inbound: { buildContext: (p: any) => buildChannelInboundEventContext({ ...p, media: toInboundMediaFacts(inputs, { messageId: id }) }) } } } : {}),
                commandAuthorized: true, inboundAccessAuthorized: true,
                assertAuthority: () => signal.throwIfAborted(),
                deliver: async (out: any) => {
                  const t = out.text ?? "";
                  const files = payloadMedia(out);
                  if (files.length === 0) { if (t.trim()) await sendWithReply(client, creds.ownerChatId, t, await replyTarget()); return; }
                  const failed: string[] = [];
                  for (let i = 0; i < files.length; i++) {
                    try { await sendOneFile(client, creds.ownerChatId, files[i], i === 0 && t.trim() ? t : undefined); }
                    catch (e: any) { failed.push(`${files[i].split("/").pop()}: ${String(e?.message ?? e).slice(0, 120)}`); }
                  }
                  if (failed.length) await sendWithReply(client, creds.ownerChatId, `${t.trim() ? t + "\n\n" : ""}I couldn't send: ${failed.join("; ")}`, await replyTarget());
                },
                onRecordError: (e: any) => ctx.log?.error?.(`bluechatbox record failed: ${String(e)}`),
                onDispatchError: (e: any) => ctx.log?.error?.(`bluechatbox dispatch failed: ${String(e)}`),
              } as any);
              } finally { clearInterval(typingTimer); await setTyping(false); }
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
