import { createRequire } from "node:module";
import { loadCreds } from "./client.js";
import * as sc from "./sidechats.js";
import * as gr from "./groups.js";
const need = createRequire(import.meta.url);
const load = (name) => {
  try {
    return need(`openclaw/plugin-sdk/${name}`);
  } catch {
    return {};
  }
};
const adapterSdk = load("approval-handler-adapter-runtime");
const handlerSdk = load("approval-handler-runtime");
const deliverySdk = load("approval-delivery-runtime");
const contextSdk = load("channel-runtime-context");
const ID = "bluechatbox";
const MAX_COMMAND = 3e3;
const waiting = /* @__PURE__ */ new Map();
let deps = {};
function chatForRequest(cfg, request) {
  const main = loadCreds()?.ownerChatId;
  if (!main) return void 0;
  const r = request?.request ?? {};
  const key = String(r.sessionKey ?? "");
  const source = String(r.turnSourceChannel ?? "").toLowerCase();
  if (source && source !== ID) return void 0;
  if (gr.groupChatOf(key)) return main;
  if (!sc.isOwnerSession(cfg, key)) return source === ID ? main : void 0;
  const thread = /:thread:([0-9a-f-]{36})$/i.exec(key)?.[1];
  return thread && sc.isOwnerChat(thread) ? thread : main;
}
const code = (t) => {
  const fence = "`".repeat(Math.max(3, ...[...t.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${fence}
${t}
${fence}`;
};
const oneLine = (t, n) => sc.cut(String(t ?? ""), n);
function pendingCard(view) {
  const exec = view.approvalKind === "exec";
  const what = String((exec ? view.commandText : view.operationSummary ?? view.description ?? view.title) ?? "").trim();
  const long = what.length > MAX_COMMAND;
  const lines = [
    exec ? "I need your OK to run this command:" : view.approvalKind === "plugin" ? `I need your OK: ${oneLine(view.title, 200)}` : "I need your OK to change OpenClaw's setup:",
    exec ? code(long ? what.slice(0, MAX_COMMAND) : what) : what === String(view.title ?? "").trim() ? "" : what.slice(0, MAX_COMMAND),
    long ? `\u2026 and ${what.length - MAX_COMMAND} more characters. It's too long to show here in full, so it can only be allowed in OpenClaw itself.` : "",
    exec && view.cwd ? `In the folder ${oneLine(view.cwd, 200)}` : "",
    exec && view.host === "node" ? `On another computer: ${oneLine(view.nodeId ?? "a connected node", 80)}` : "",
    view.warningText ? `\u26A0\uFE0F ${oneLine(view.warningText, 400)}` : ""
  ].filter(Boolean);
  const actions = (view.actions ?? []).filter((a) => a?.decision && (!long || a.decision === "deny"));
  const buttons = actions.map((a) => ({ label: a.decision === "allow-once" ? "Allow once" : a.decision === "allow-always" ? "Always allow" : "Don't allow", reply: `/approve ${view.approvalId} ${a.decision}` }));
  return { text: lines.join("\n"), buttons };
}
function finalText(view) {
  const what = oneLine(view.approvalKind === "exec" ? view.commandText : view.operationSummary ?? view.title, 300);
  const how = view.phase === "expired" || view.terminalStatus === "expired" ? "\u231B Not answered in time, so it wasn't allowed" : view.terminalStatus === "cancelled" ? "Cancelled" : view.decision === "deny" ? "\u2715 Not allowed" : view.decision === "allow-always" ? "\u2713 Always allowed" : "\u2713 Allowed once";
  return `${how}: ${what}`;
}
async function post(card) {
  if (!deps.client || !deps.send) throw new Error("BlueChatBox isn't connected");
  card.plain = ![...waiting.values()].some((c) => c !== card && c.chatId === card.chatId && c.plain);
  const buttons = card.plain ? card.buttons.map((b) => ({ label: b.label, reply: b.label })) : card.buttons;
  card.messageId = await deps.send(deps.client, card.chatId, card.text, buttons);
}
async function retire(messageId) {
  if (messageId) try {
    await deps.client?.call("edit_message", { message_id: messageId, content: "\u2193 Asked again below" });
  } catch {
  }
}
async function repost(chatId) {
  for (const card of [...waiting.values()]) {
    if (card.chatId !== chatId || !card.messageId || card.expires < Date.now()) continue;
    const old = card.messageId;
    try {
      await post(card);
      await retire(old);
    } catch (e) {
      deps.log?.(`bluechatbox: couldn't show an approval again: ${e?.message ?? e}`);
    }
  }
}
function answer(chatId, text) {
  const said = text.trim().replace(/’/g, "'").toLowerCase();
  for (const c of waiting.values()) if (c.plain && c.chatId === chatId && c.expires > Date.now()) return c.buttons.find((b) => b.label.toLowerCase() === said)?.reply;
  return void 0;
}
const isWaiting = (chatId) => [...waiting.values()].some((c) => c.chatId === chatId);
function start(ctx, client, send, log) {
  deps = { client, send, log };
  waiting.clear();
  const reg = contextSdk.registerChannelRuntimeContext;
  if (typeof reg !== "function" || !approvalCapability) return;
  try {
    reg({ channelRuntime: ctx.channelRuntime, channelId: ID, accountId: ctx.accountId ?? "default", capability: adapterSdk.CHANNEL_APPROVAL_NATIVE_RUNTIME_CONTEXT_CAPABILITY, context: { ready: true }, abortSignal: ctx.abortSignal });
  } catch (e) {
    log(`bluechatbox: approvals can't be shown here: ${e?.message ?? e}`);
  }
}
const connected = () => !!loadCreds()?.ownerChatId;
const isOwner = (senderId) => {
  const c = loadCreds();
  const id = String(senderId ?? "").replace(/^bluechatbox:/i, "");
  return !!c && !!id && (id === c.ownerChatId || id === c.ownerUserId);
};
function build() {
  if (typeof handlerSdk.createChannelApprovalNativeRuntimeAdapterAsync !== "function" || typeof adapterSdk.createLazyChannelApprovalNativeRuntimeAdapterAsync !== "function" || typeof deliverySdk.createApproverRestrictedNativeApprovalCapabilityAsync !== "function") return void 0;
  const eventKinds = ["exec", "plugin", "system-agent"];
  const shouldHandle = (p) => !!chatForRequest(p.cfg, p.request);
  const runtime = handlerSdk.createChannelApprovalNativeRuntimeAdapterAsync({
    eventKinds,
    availability: { isConfigured: async () => connected(), shouldHandle: async (p) => shouldHandle(p) },
    presentation: {
      buildPendingPayload: ({ view, request }) => ({ ...pendingCard(view), expires: request?.expiresAtMs ?? view.expiresAtMs ?? 0 }),
      buildResolvedResult: ({ view }) => ({ kind: "update", payload: { text: finalText(view) } }),
      buildExpiredResult: ({ view }) => ({ kind: "update", payload: { text: finalText({ ...view, phase: "expired" }) } })
    },
    transport: {
      prepareTarget: ({ plannedTarget }) => {
        const chatId = String(plannedTarget.target.to);
        return { dedupeKey: `${ID}:${chatId}`, target: { chatId } };
      },
      deliverPending: async ({ preparedTarget, pendingPayload, request }) => {
        const card = { chatId: preparedTarget.chatId, id: String(request.id), text: pendingPayload.text, buttons: pendingPayload.buttons, expires: pendingPayload.expires || Date.now() + 30 * 6e4 };
        waiting.set(card.id, card);
        try {
          await post(card);
        } catch (e) {
          waiting.delete(card.id);
          throw e;
        }
        return card;
      },
      updateEntry: async ({ entry, payload }) => {
        waiting.delete(entry.id);
        if (isWaiting(entry.chatId)) void repost(entry.chatId);
        try {
          await deps.client?.call("edit_message", { message_id: entry.messageId, content: payload.text });
        } catch {
        }
      }
    },
    observe: { onDeliveryError: ({ error, request }) => deps.log?.(`bluechatbox: couldn't show approval ${request?.id}: ${error?.message ?? error}`) }
  });
  return deliverySdk.createApproverRestrictedNativeApprovalCapabilityAsync({
    channel: ID,
    channelLabel: "BlueChatBox",
    listAccountIds: () => connected() ? ["default"] : [],
    hasApprovers: () => connected(),
    isExecAuthorizedSender: ({ senderId }) => isOwner(senderId),
    isPluginAuthorizedSender: ({ senderId }) => isOwner(senderId),
    isNativeDeliveryEnabled: async () => connected(),
    resolveNativeDeliveryMode: () => "channel",
    requireMatchingTurnSourceChannel: true,
    resolveOriginTarget: ({ cfg, request }) => {
      const to = chatForRequest(cfg, request);
      return to ? { to } : null;
    },
    nativeRuntimeAsync: adapterSdk.createLazyChannelApprovalNativeRuntimeAdapterAsync({ capabilityBoundary: true, eventKinds, isConfigured: async () => connected(), shouldHandle: async (p) => shouldHandle(p), load: async () => runtime })
  });
}
const approvalCapability = (() => {
  try {
    return build();
  } catch {
    return void 0;
  }
})();
export {
  answer,
  approvalCapability,
  chatForRequest,
  finalText,
  isWaiting,
  pendingCard,
  repost,
  start
};
