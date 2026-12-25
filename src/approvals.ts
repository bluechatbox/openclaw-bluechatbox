// OpenClaw's own approvals ("run this command?", a plugin's request, a change to OpenClaw itself), as a card with
// buttons in the owner's private chat. The task that asked keeps waiting meanwhile, so the card can't be part of its
// reply: OpenClaw hands it over separately ("native approval delivery").
//
// Only requests that came from BlueChatBox get a card here, and the card always goes to a chat of the owner's: a
// request made in a group goes to the owner's main chat, never to the group. A tap comes back as the owner's own
// message, which is passed on as "/approve <id> <decision>"; OpenClaw decides whether it counts.
import { createRequire } from "node:module";
import { BcbClient, loadCreds } from "./client.js";
import * as sc from "./sidechats.js";
import * as gr from "./groups.js";

// Loaded this way because an older OpenClaw may not have them; without them approvals work as before.
const need = createRequire(import.meta.url);
const load = (name: string): any => { try { return need(`openclaw/plugin-sdk/${name}`); } catch { return {}; } };
const adapterSdk = load("approval-handler-adapter-runtime");
const handlerSdk = load("approval-handler-runtime");
const deliverySdk = load("approval-delivery-runtime");
const contextSdk = load("channel-runtime-context");

const ID = "bluechatbox";
const MAX_COMMAND = 3000;
type Btn = { label: string; reply: string };
type Card = { chatId: string; messageId?: string; id: string; text: string; buttons: Btn[]; expires: number; plain?: boolean };
type Send = (c: BcbClient, chatId: string, text: string, buttons?: Btn[]) => Promise<string | undefined>;

// Cards still waiting for an answer, by approval id.
const waiting = new Map<string, Card>();
let deps: { client?: BcbClient; send?: Send; log?: (t: string) => void } = {};

/** The owner's chat a request belongs in, or undefined when it didn't come from BlueChatBox. */
export function chatForRequest(cfg: any, request: any): string | undefined {
  const main = loadCreds()?.ownerChatId;
  if (!main) return undefined;
  const r = request?.request ?? {};
  const key = String(r.sessionKey ?? "");
  const source = String(r.turnSourceChannel ?? "").toLowerCase();
  if (source && source !== ID) return undefined;
  if (gr.groupChatOf(key)) return main;
  if (!sc.isOwnerSession(cfg, key)) return source === ID ? main : undefined;
  const thread = /:thread:([0-9a-f-]{36})$/i.exec(key)?.[1];
  return thread && sc.isOwnerChat(thread) ? thread : main;
}

const code = (t: string) => { const fence = "`".repeat(Math.max(3, ...[...t.matchAll(/`+/g)].map(m => m[0].length + 1))); return `${fence}\n${t}\n${fence}`; };
const oneLine = (t: string, n: number) => sc.cut(String(t ?? ""), n);

export function pendingCard(view: any): { text: string; buttons: Btn[] } {
  const exec = view.approvalKind === "exec";
  const what = String((exec ? view.commandText : view.operationSummary ?? view.description ?? view.title) ?? "").trim();
  const long = what.length > MAX_COMMAND;
  const lines = [
    exec ? "I need your OK to run this command:" : view.approvalKind === "plugin" ? `I need your OK: ${oneLine(view.title, 200)}` : "I need your OK to change OpenClaw's setup:",
    exec ? code(long ? what.slice(0, MAX_COMMAND) : what) : what === String(view.title ?? "").trim() ? "" : what.slice(0, MAX_COMMAND),
    long ? `… and ${what.length - MAX_COMMAND} more characters. It's too long to show here in full, so it can only be allowed in OpenClaw itself.` : "",
    exec && view.cwd ? `In the folder ${oneLine(view.cwd, 200)}` : "",
    exec && view.host === "node" ? `On another computer: ${oneLine(view.nodeId ?? "a connected node", 80)}` : "",
    view.warningText ? `⚠️ ${oneLine(view.warningText, 400)}` : "",
  ].filter(Boolean);
  // The owner has to see all of what they allow.
  const actions = (view.actions ?? []).filter((a: any) => a?.decision && (!long || a.decision === "deny"));
  const buttons = actions.map((a: any) => ({ label: a.decision === "allow-once" ? "Allow once" : a.decision === "allow-always" ? "Always allow" : "Don't allow", reply: `/approve ${view.approvalId} ${a.decision}` }));
  return { text: lines.join("\n"), buttons };
}

export function finalText(view: any): string {
  const what = oneLine(view.approvalKind === "exec" ? view.commandText : view.operationSummary ?? view.title, 300);
  const how = view.phase === "expired" || view.terminalStatus === "expired" ? "⌛ Not answered in time, so it wasn't allowed"
    : view.terminalStatus === "cancelled" ? "Cancelled" : view.decision === "deny" ? "✕ Not allowed" : view.decision === "allow-always" ? "✓ Always allowed" : "✓ Allowed once";
  return `${how}: ${what}`;
}

async function post(card: Card) {
  if (!deps.client || !deps.send) throw new Error("BlueChatBox isn't connected");
  // A tap shows in the chat as the owner's words, so it says "Allow once", not "/approve 3f2a… allow-once" (see
  // `answer`). If another card there is waiting for those same words, this one's buttons name their request.
  card.plain = ![...waiting.values()].some(c => c !== card && c.chatId === card.chatId && c.plain);
  const buttons = card.plain ? card.buttons.map(b => ({ label: b.label, reply: b.label })) : card.buttons;
  card.messageId = await deps.send(deps.client, card.chatId, card.text, buttons);
}
async function retire(messageId?: string) {
  if (messageId) try { await deps.client?.call("edit_message", { message_id: messageId, content: "↓ Asked again below" }); } catch { /* over 10 minutes old: its buttons are gone anyway */ }
}

/** Buttons go away when the owner writes something else. If a request in that chat is still waiting, show it again. */
export async function repost(chatId: string) {
  for (const card of [...waiting.values()]) {
    if (card.chatId !== chatId || !card.messageId || card.expires < Date.now()) continue;
    const old = card.messageId;
    try { await post(card); await retire(old); } catch (e: any) { deps.log?.(`bluechatbox: couldn't show an approval again: ${e?.message ?? e}`); }
  }
}
/** "Allow once" from the owner while a card with that button waits in the chat: the command it stands for. */
export function answer(chatId: string, text: string): string | undefined {
  const said = text.trim().replace(/’/g, "'").toLowerCase();
  for (const c of waiting.values()) if (c.plain && c.chatId === chatId && c.expires > Date.now()) return c.buttons.find(b => b.label.toLowerCase() === said)?.reply;
  return undefined;
}
export const isWaiting = (chatId: string) => [...waiting.values()].some(c => c.chatId === chatId);

/** Called when the channel starts: OpenClaw starts sending approvals once this is registered. */
export function start(ctx: any, client: BcbClient, send: Send, log: (t: string) => void) {
  deps = { client, send, log }; waiting.clear();
  const reg = contextSdk.registerChannelRuntimeContext;
  if (typeof reg !== "function" || !approvalCapability) return;
  try { reg({ channelRuntime: ctx.channelRuntime, channelId: ID, accountId: ctx.accountId ?? "default", capability: adapterSdk.CHANNEL_APPROVAL_NATIVE_RUNTIME_CONTEXT_CAPABILITY, context: { ready: true }, abortSignal: ctx.abortSignal }); }
  catch (e: any) { log(`bluechatbox: approvals can't be shown here: ${e?.message ?? e}`); }
}

const connected = () => !!loadCreds()?.ownerChatId;
// In a private chat OpenClaw knows the owner by that chat's id; in a group by their user id.
const isOwner = (senderId?: string | null) => {
  const c = loadCreds(); const id = String(senderId ?? "").replace(/^bluechatbox:/i, "");
  return !!c && !!id && (id === c.ownerChatId || id === c.ownerUserId);
};

function build(): any {
  if (typeof handlerSdk.createChannelApprovalNativeRuntimeAdapterAsync !== "function" || typeof adapterSdk.createLazyChannelApprovalNativeRuntimeAdapterAsync !== "function"
    || typeof deliverySdk.createApproverRestrictedNativeApprovalCapabilityAsync !== "function") return undefined;
  const eventKinds = ["exec", "plugin", "system-agent"];
  const shouldHandle = (p: any) => !!chatForRequest(p.cfg, p.request);
  const runtime = handlerSdk.createChannelApprovalNativeRuntimeAdapterAsync({
    eventKinds,
    availability: { isConfigured: async () => connected(), shouldHandle: async (p: any) => shouldHandle(p) },
    presentation: {
      buildPendingPayload: ({ view, request }: any) => ({ ...pendingCard(view), expires: request?.expiresAtMs ?? view.expiresAtMs ?? 0 }),
      buildResolvedResult: ({ view }: any) => ({ kind: "update", payload: { text: finalText(view) } }),
      buildExpiredResult: ({ view }: any) => ({ kind: "update", payload: { text: finalText({ ...view, phase: "expired" }) } }),
    },
    transport: {
      prepareTarget: ({ plannedTarget }: any) => { const chatId = String(plannedTarget.target.to); return { dedupeKey: `${ID}:${chatId}`, target: { chatId } }; },
      deliverPending: async ({ preparedTarget, pendingPayload, request }: any) => {
        const card: Card = { chatId: preparedTarget.chatId, id: String(request.id), text: pendingPayload.text, buttons: pendingPayload.buttons, expires: pendingPayload.expires || Date.now() + 30 * 60_000 };
        waiting.set(card.id, card);
        try { await post(card); } catch (e) { waiting.delete(card.id); throw e; }
        return card;
      },
      updateEntry: async ({ entry, payload }: any) => {
        waiting.delete(entry.id);
        if (isWaiting(entry.chatId)) void repost(entry.chatId);   // answering one takes the others' buttons away
        try { await deps.client?.call("edit_message", { message_id: entry.messageId, content: payload.text }); }
        catch { /* over 10 minutes old, or deleted: the card can't be answered any more either way */ }
      },
    },
    observe: { onDeliveryError: ({ error, request }: any) => deps.log?.(`bluechatbox: couldn't show approval ${request?.id}: ${error?.message ?? error}`) },
  });
  return deliverySdk.createApproverRestrictedNativeApprovalCapabilityAsync({
    channel: ID, channelLabel: "BlueChatBox",
    listAccountIds: () => connected() ? ["default"] : [],
    hasApprovers: () => connected(),
    isExecAuthorizedSender: ({ senderId }: any) => isOwner(senderId),
    isPluginAuthorizedSender: ({ senderId }: any) => isOwner(senderId),
    isNativeDeliveryEnabled: async () => connected(),
    resolveNativeDeliveryMode: () => "channel",
    requireMatchingTurnSourceChannel: true,
    resolveOriginTarget: ({ cfg, request }: any) => { const to = chatForRequest(cfg, request); return to ? { to } : null; },
    nativeRuntimeAsync: adapterSdk.createLazyChannelApprovalNativeRuntimeAdapterAsync({ capabilityBoundary: true, eventKinds, isConfigured: async () => connected(), shouldHandle: async (p: any) => shouldHandle(p), load: async () => runtime }),
  });
}
export const approvalCapability: any = (() => { try { return build(); } catch { return undefined; } })();
