import { createChatChannelPlugin, createChannelPluginBase } from "openclaw/plugin-sdk/channel-core";
import { dispatchInboundDirectDm } from "openclaw/plugin-sdk/channel-inbound";
import { BcbClient, loadCreds, saveCreds } from "./client.js";
const ID = "bluechatbox";
function section(cfg) {
  return cfg?.channels?.[ID] ?? {};
}
function extractMessages(r) {
  if (Array.isArray(r)) return r;
  if (Array.isArray(r?.messages)) return r.messages;
  return [];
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
        const r = await c.call("send_message", { chat_id: creds.ownerChatId, content: params.text, ...params.replyToId ? { reply_to: params.replyToId } : {} });
        return { messageId: String(r?.message?.id ?? r?.id ?? Date.now()) };
      }
    },
    base: {
      sendMedia: async (params) => {
        const creds = loadCreds();
        if (!creds?.ownerChatId) throw new Error("BlueChatBox is not connected yet");
        const c = new BcbClient(creds);
        const url = params.mediaUrl ?? params.url;
        if (url && /^https?:/.test(url)) await c.call("send_file", { chat_id: creds.ownerChatId, url, caption: params.text });
        else throw new Error("BlueChatBox v0.1 can send media only from public URLs");
      }
    }
  }
});
const bluechatboxPlugin = {
  ...basePlugin,
  meta: { ...basePlugin.meta, label: "BlueChatBox", selectionLabel: "BlueChatBox", docsPath: "/channels/bluechatbox", blurb: "Chat with your OpenClaw agent from the BlueChatBox app on iPhone, Android, Mac and web." },
  gateway: {
    apiVersion: 2,
    startAccount: async (ctx) => {
      const creds = loadCreds();
      if (!creds?.ownerChatId) throw new Error("BlueChatBox not connected. Run: openclaw bluechatbox connect");
      const client = new BcbClient(creds);
      const signal = ctx.abortSignal;
      const seen = /* @__PURE__ */ new Set();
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
              if (m.chat_id) {
                after[m.chat_id] = Math.max(after[m.chat_id] ?? 0, m.seq ?? 0);
                creds.cursors = { ...after };
                try {
                  saveCreds(creds);
                } catch {
                }
              }
              const id = String(m.id ?? m.message_id ?? `${m.chat_id}:${m.seq}`);
              if (seen.has(id)) continue;
              seen.add(id);
              if (seen.size > 2e3) seen.clear();
              if (m.chat_id !== creds.ownerChatId) continue;
              if (creds.ownerUserId && m.user_id && String(m.user_id) !== creds.ownerUserId) continue;
              if (m.is_mine || m.from_self) continue;
              const text = String(m.content ?? m.text ?? "");
              if (!text.trim()) continue;
              const owner = String(m.user_id ?? m.sender_id ?? "owner");
              try {
                await client.call("set_typing", { chat_id: creds.ownerChatId, typing: true }, signal);
              } catch {
              }
              await dispatchInboundDirectDm({
                channelIngress: "unsupported",
                cfg: ctx.cfg,
                channel: ID,
                channelLabel: "BlueChatBox",
                accountId: "default",
                peer: { kind: "direct", id: owner },
                senderId: owner,
                senderAddress: `bluechatbox:${owner}`,
                recipientAddress: `bluechatbox:${creds.agentName}`,
                conversationLabel: "BlueChatBox owner chat",
                rawBody: text,
                bodyForAgent: text,
                messageId: id,
                commandAuthorized: true,
                inboundAccessAuthorized: true,
                assertAuthority: () => signal.throwIfAborted(),
                deliver: async (out) => {
                  const t = out.text ?? "";
                  if (t.trim()) await client.call("send_message", { chat_id: creds.ownerChatId, content: t, reply_to: id });
                },
                onRecordError: (e) => ctx.log?.error?.(`bluechatbox record failed: ${String(e)}`),
                onDispatchError: (e) => ctx.log?.error?.(`bluechatbox dispatch failed: ${String(e)}`)
              });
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
  bluechatboxPlugin
};
