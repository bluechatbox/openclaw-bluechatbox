import { createChatChannelPlugin, createChannelPluginBase } from "openclaw/plugin-sdk/channel-core";
import { dispatchInboundDirectDm, buildChannelInboundEventContext, toInboundMediaFacts } from "openclaw/plugin-sdk/channel-inbound";
import { parseAttachments, downloadAttachment, readLocalFile, DEFAULT_MAX_IN_MB } from "./media.js";
import { BcbClient, loadCreds, saveCreds } from "./client.js";
import { lastInbound } from "./tools.js";
const ID = "bluechatbox";
function section(cfg) {
  return cfg?.channels?.[ID] ?? {};
}
function extractMessages(r) {
  if (Array.isArray(r)) return r;
  if (Array.isArray(r?.messages)) return r.messages;
  return [];
}
const MAX_MSG = 3900;
function splitText(text, max = MAX_MSG) {
  const out = [];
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
async function sendOne(c, chatId, content, replyTo, signal) {
  try {
    return await c.call("send_message", { chat_id: chatId, content, ...replyTo ? { reply_to: replyTo } : {} }, signal);
  } catch (e) {
    if (replyTo && /isn't in this chat|not in this chat|reply/i.test(String(e?.message ?? e))) {
      return await c.call("send_message", { chat_id: chatId, content }, signal);
    }
    throw e;
  }
}
function bcbBullets(text) {
  let inCode = false;
  return text.split("\n").map((line) => {
    if (/^\s*```/.test(line)) {
      inCode = !inCode;
      return line;
    }
    if (inCode) return line;
    return line.replace(/^(\s*)[-*] (?=\S)/, "$1\u2022 ");
  }).join("\n");
}
async function sendWithReply(c, chatId, content, replyTo, signal) {
  const parts = splitText(bcbBullets(content));
  let last;
  for (let i = 0; i < parts.length; i++) last = await sendOne(c, chatId, parts[i], i === 0 ? replyTo : void 0, signal);
  return last;
}
async function sendOneFile(c, chatId, src, caption) {
  if (caption) caption = bcbBullets(caption);
  if (caption && caption.length > MAX_MSG) {
    const r = await sendOneFile(c, chatId, src);
    await sendWithReply(c, chatId, caption);
    return r;
  }
  if (/^https?:/i.test(src)) {
    return await c.call("send_file", { chat_id: chatId, url: src, ...caption ? { caption } : {} });
  }
  const f = readLocalFile(src.replace(/^file:\/\//, ""));
  return await c.call("send_file", { chat_id: chatId, data_base64: f.data, filename: f.filename, ...f.mime ? { mime_type: f.mime } : {}, ...caption ? { caption } : {} });
}
function payloadMedia(out) {
  const list = [...Array.isArray(out?.mediaUrls) ? out.mediaUrls : [], ...out?.mediaUrl ? [out.mediaUrl] : []];
  return [...new Set(list.filter((u) => typeof u === "string" && u))];
}
const basePlugin = createChatChannelPlugin({
  base: createChannelPluginBase({
    id: ID,
    config: {
      listAccountIds: () => ["default"],
      resolveAccount: (cfg) => ({ accountId: "default", configured: !!loadCreds()?.ownerChatId, enabled: section(cfg).enabled !== false }),
      inspectAccount: (cfg) => ({ enabled: section(cfg).enabled !== false, configured: !!loadCreds()?.ownerChatId, tokenStatus: loadCreds() ? "available" : "missing" })
    },
    setup: {
      applyAccountConfig: ({ cfg, input }) => ({ ...cfg, channels: { ...cfg.channels, [ID]: { ...section(cfg), ...input, enabled: true } } })
    }
  }),
  // The owner is the only person who can DM an agent on BlueChatBox, so DMs are pre-authorised.
  security: { dm: { channelKey: ID, resolvePolicy: () => "open", resolveAllowFrom: () => ["*"], defaultPolicy: "open" } },
  outbound: {
    attachedResults: {
      channel: ID,
      sendText: async (params) => {
        const creds = loadCreds();
        if (!creds?.ownerChatId) throw new Error("BlueChatBox is not connected yet. Run: openclaw bluechatbox connect");
        const c = new BcbClient(creds);
        const r = await sendWithReply(c, creds.ownerChatId, params.text, params.replyToId);
        return { messageId: String(r?.message?.id ?? r?.id ?? Date.now()) };
      },
      sendMedia: async (params) => {
        const creds = loadCreds();
        if (!creds?.ownerChatId) throw new Error("BlueChatBox is not connected yet");
        const c = new BcbClient(creds);
        const src = params.filePath ?? params.mediaPath ?? params.path ?? params.mediaUrl ?? params.url;
        if (!src) throw new Error("BlueChatBox sendMedia got no file or URL");
        const r = await sendOneFile(c, creds.ownerChatId, String(src), params.text || params.caption || void 0);
        return { messageId: String(r?.message?.id ?? r?.id ?? Date.now()) };
      }
    }
  }
});
const bluechatboxPlugin = {
  ...basePlugin,
  meta: { ...basePlugin.meta, label: "BlueChatBox", selectionLabel: "BlueChatBox", docsPath: "/channels/bluechatbox", blurb: "Chat with your OpenClaw agent from the BlueChatBox app on iPhone, Android, Mac and web." },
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
      }
    }
  },
  gateway: {
    apiVersion: 2,
    startAccount: async (ctx) => {
      const creds = loadCreds();
      if (!creds?.ownerChatId) throw new Error("BlueChatBox not connected. Run: openclaw bluechatbox connect");
      const client = new BcbClient(creds);
      const signal = ctx.abortSignal;
      const seen = /* @__PURE__ */ new Set();
      const cfgMb = Number(ctx.cfg?.agents?.defaults?.mediaMaxMb);
      const maxIn = (cfgMb > 0 ? cfgMb : DEFAULT_MAX_IN_MB) * 1024 * 1024;
      let after = {};
      let backoff = 1e3;
      ctx.log?.info?.(`bluechatbox: listening as ${creds.agentName}`);
      if (creds.cursors && Object.keys(creds.cursors).length) {
        after = { ...creds.cursors };
      } else try {
        const prime = extractMessages(await client.call("wait_for_messages", { timeout_seconds: 0 }, signal));
        for (const m of prime) {
          after[m.chat_id] = Math.max(after[m.chat_id] ?? 0, m.seq ?? 0);
        }
        creds.cursors = { ...after };
        saveCreds(creds);
      } catch {
      }
      (async () => {
        while (!signal.aborted) {
          try {
            const r = await client.call("wait_for_messages", { after_seq_by_chat: after, timeout_seconds: 25 }, signal);
            backoff = 1e3;
            for (const m of extractMessages(r)) {
              if (m.chat_id) after[m.chat_id] = Math.max(after[m.chat_id] ?? 0, m.seq ?? 0);
              const id = String(m.id ?? m.message_id ?? `${m.chat_id}:${m.seq}`);
              try {
                if (seen.has(id)) continue;
                seen.add(id);
                if (seen.size > 2e3) seen.clear();
                if (m.chat_id !== creds.ownerChatId) continue;
                if (m.id ?? m.message_id) lastInbound.id = String(m.id ?? m.message_id);
                const sid = String(m.sender?.user_id ?? m.user_id ?? m.sender_id ?? "");
                if (creds.ownerUserId && sid && sid !== creds.ownerUserId) continue;
                if (!sid && creds.ownerUserId) continue;
                if (m.sender?.is_agent || m.is_mine || m.from_self) continue;
                const raw = String(m.content ?? m.text ?? "");
                const { text, items } = parseAttachments(raw);
                if (!text && items.length === 0) continue;
                const inputs = [];
                const problems = [];
                for (const a of items) {
                  const r2 = await downloadAttachment(a, maxIn, signal);
                  if (r2.ok) inputs.push({ path: r2.saved.path, contentType: r2.saved.contentType, fileName: r2.saved.fileName, width: a.width, height: a.height, messageId: String(m.id ?? "") || void 0 });
                  else problems.push(r2.reason === "too_large" ? `${r2.name} is over ${Math.round(maxIn / 1048576)} MB` : `${r2.name} could not be downloaded`);
                }
                if (problems.length) {
                  try {
                    await client.call("send_message", { chat_id: creds.ownerChatId, content: `I couldn't open: ${problems.join("; ")}.`, reply_to: id });
                  } catch {
                  }
                }
                if (!text && inputs.length === 0) continue;
                const owner = sid || "owner";
                const tries = creds.inflight?.id === id ? (creds.inflight.tries ?? 0) + 1 : 1;
                if (tries > 2) {
                  ctx.log?.warn?.(`bluechatbox: skipping message ${id} after ${tries - 1} failed attempts`);
                  try {
                    await client.call("send_message", { chat_id: creds.ownerChatId, content: "Sorry, I couldn't answer that message. Please send it again or rephrase it.", reply_to: id });
                  } catch {
                  }
                  continue;
                }
                creds.inflight = { id, tries };
                try {
                  saveCreds(creds);
                } catch {
                }
                let quote = "";
                const replyId = m.reply_to ?? m.reply_to_id ?? m.payload?.reply_to;
                if (replyId) {
                  try {
                    const rr = await client.call("read_messages", { chat_id: creds.ownerChatId, limit: 100 }, signal);
                    const found = extractMessages(rr).find((x) => String(x.id) === String(replyId));
                    if (found) {
                      const body = parseAttachments(String(found.content ?? "")).text.replace(/\s+/g, " ").trim();
                      const what = body ? body.length > 300 ? body.slice(0, 300) + "\u2026" : body : "a photo or file";
                      quote = `[Replying to ${found.author ?? "an earlier message"}: "${what}"]
`;
                    }
                  } catch {
                  }
                }
                const setTyping = async (on) => {
                  try {
                    await client.call("set_typing", { chat_id: creds.ownerChatId, typing: on }, signal);
                  } catch {
                  }
                };
                await setTyping(true);
                const typingStarted = Date.now();
                const typingTimer = setInterval(() => {
                  if (Date.now() - typingStarted < 18e4) void setTyping(true);
                }, 4e3);
                let replyTargetP = null;
                const replyTarget = () => replyTargetP ??= (async () => {
                  try {
                    const rr = await client.call("read_messages", { chat_id: creds.ownerChatId, limit: 20 }, signal);
                    const newer = extractMessages(rr).some((x) => (x.seq ?? 0) > (m.seq ?? 0) && !x.is_ai);
                    return newer ? id : void 0;
                  } catch {
                    return void 0;
                  }
                })();
                try {
                  await dispatchInboundDirectDm({
                    channelIngress: "unsupported",
                    cfg: ctx.cfg,
                    channel: ID,
                    channelLabel: "BlueChatBox",
                    accountId: "default",
                    peer: { kind: "direct", id: creds.ownerChatId },
                    senderId: creds.ownerChatId,
                    senderAddress: `bluechatbox:${creds.ownerChatId}`,
                    recipientAddress: `bluechatbox:${creds.agentName}`,
                    conversationLabel: "BlueChatBox owner chat",
                    rawBody: text,
                    bodyForAgent: quote + text,
                    messageId: id,
                    ...inputs.length ? { channelRuntime: { inbound: { buildContext: (p) => buildChannelInboundEventContext({ ...p, media: toInboundMediaFacts(inputs, { messageId: id }) }) } } } : {},
                    commandAuthorized: true,
                    inboundAccessAuthorized: true,
                    assertAuthority: () => signal.throwIfAborted(),
                    deliver: async (out) => {
                      const t = out.text ?? "";
                      const files = payloadMedia(out);
                      if (files.length === 0) {
                        if (t.trim()) await sendWithReply(client, creds.ownerChatId, t, await replyTarget());
                        return;
                      }
                      const failed = [];
                      for (let i = 0; i < files.length; i++) {
                        try {
                          await sendOneFile(client, creds.ownerChatId, files[i], i === 0 && t.trim() ? t : void 0);
                        } catch (e) {
                          failed.push(`${files[i].split("/").pop()}: ${String(e?.message ?? e).slice(0, 120)}`);
                        }
                      }
                      if (failed.length) await sendWithReply(client, creds.ownerChatId, `${t.trim() ? t + "\n\n" : ""}I couldn't send: ${failed.join("; ")}`, await replyTarget());
                    },
                    onRecordError: (e) => ctx.log?.error?.(`bluechatbox record failed: ${String(e)}`),
                    onDispatchError: (e) => ctx.log?.error?.(`bluechatbox dispatch failed: ${String(e)}`)
                  });
                } finally {
                  clearInterval(typingTimer);
                  await setTyping(false);
                }
              } finally {
                if (signal.aborted) {
                  if (creds.inflight?.id === id) {
                    creds.inflight = { id, tries: Math.max(0, creds.inflight.tries - 1) };
                    try {
                      saveCreds(creds);
                    } catch {
                    }
                  }
                } else {
                  if (creds.inflight?.id === id) delete creds.inflight;
                  creds.cursors = { ...after };
                  try {
                    saveCreds(creds);
                  } catch {
                  }
                }
              }
            }
          } catch (e) {
            if (signal.aborted) break;
            ctx.log?.warn?.(`bluechatbox poll error: ${e?.message ?? e}`);
            await new Promise((r) => setTimeout(r, backoff));
            backoff = Math.min(backoff * 2, 6e4);
          }
        }
      })();
      await new Promise((res) => signal.addEventListener("abort", () => res(), { once: true }));
    }
  }
};
export {
  bcbBullets,
  bluechatboxPlugin,
  splitText
};
