import { jsonResult } from "openclaw/plugin-sdk/channel-actions";
import { BcbClient, loadCreds } from "./client.js";
import { parseAttachments, placeText } from "./media.js";
import * as sc from "./sidechats.js";
import * as gr from "./groups.js";
const ACTIONS = ["read", "delete", "unsend", "pin", "unpin", "list-pins", "poll", "poll-vote"];
function str(p, ...keys) {
  for (const k of keys) {
    const v = p?.[k] ?? p?.[k.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase())];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number") return String(v);
  }
  return void 0;
}
function num(p, ...keys) {
  for (const k of keys) {
    const v = Number(p?.[k] ?? p?.[k.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase())]);
    if (Number.isFinite(v) && v > 0) return Math.floor(v);
  }
  return void 0;
}
function list(p, ...keys) {
  for (const k of keys) {
    const v = p?.[k] ?? p?.[k.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase())];
    if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
    if (typeof v === "string" && v.trim()) return v.split(/\n|\|/).map((x) => x.trim()).filter(Boolean);
  }
  return [];
}
function endsAfter(hours) {
  if (!hours) return void 0;
  const steps = [[1, "1h"], [4, "4h"], [8, "8h"], [24, "24h"], [72, "3d"], [168, "1w"]];
  return (steps.find(([h]) => hours <= h) ?? steps[steps.length - 1])[1];
}
function slim(m, agentName) {
  const parsed = parseAttachments(String(m?.content ?? ""));
  const { items } = parsed, card = placeText(m);
  const text = card ? parsed.text ? `${parsed.text}
${card}` : card : parsed.text;
  return {
    id: m?.id ?? m?.message_id,
    seq: m?.seq,
    time: m?.created_at,
    author: m?.author,
    from_you: m?.is_ai !== void 0 ? !!m.is_ai : !!agentName && m?.author === agentName,
    text: text || (items?.length ? `[${items.length} attachment${items.length > 1 ? "s" : ""}]` : ""),
    ...m?.reply_to ? { reply_to: m.reply_to } : {},
    ...m?.pinned ? { pinned: true } : {},
    ...m?.poll ? { poll: m.poll } : {}
  };
}
function setup(ctx) {
  const creds = loadCreds();
  if (!creds?.ownerChatId) throw new Error("BlueChatBox is not connected yet. Run: openclaw bluechatbox connect");
  const p = ctx?.params ?? {}, t = ctx?.toolContext ?? {};
  const sk = ctx?.sessionKey ?? t.sessionKey;
  if (gr.nonOwnerSession(sk)) throw new Error("Only your owner can ask for this in a group.");
  const group = gr.groupChatOf(sk);
  const chatId = group ?? (sc.resolveChat(p.threadId, p.to, p.target, p.channelId, t.currentThreadTs, t.currentChannelId, sc.chatFromSessionKey(sk)) || creds.ownerChatId);
  return { c: new BcbClient(creds), chatId, agentName: creds.agentName };
}
const bluechatboxActions = {
  describeMessageTool: () => loadCreds()?.ownerChatId ? { actions: [...ACTIONS], capabilities: [] } : null,
  supportsAction: ({ action }) => ACTIONS.includes(action),
  handleAction: async (actx) => {
    const { action, params } = actx;
    const a = actx;
    if (String(a.toolContext?.currentChannelProvider ?? "").toLowerCase() !== "bluechatbox" && a.senderIsOwner !== true) {
      throw new Error("BlueChatBox actions only work for the agent's owner, from BlueChatBox or an owner session.");
    }
    const { c, chatId, agentName } = setup(actx);
    const view = (m) => slim(m, agentName);
    const p = params ?? {};
    switch (action) {
      case "read": {
        const limit = Math.min(num(p, "limit") ?? 20, 100);
        const before = num(p, "before", "beforeSeq");
        const r = await c.call("read_messages", { chat_id: chatId, limit: Math.min(100, limit * 4), ...before ? { before_seq: before } : {} });
        const msgs = (r?.messages ?? []).slice(-limit).map(view);
        return jsonResult({ ok: true, messages: msgs, note: "Oldest first; from_you marks your own messages. Pass before=<seq of the oldest> to read further back." });
      }
      case "search": {
        const query = str(p, "query", "q", "message", "text");
        if (!query) throw new Error("search needs a query.");
        const r = await c.call("search_messages", { query: query.slice(0, 200), chat_id: chatId, limit: Math.min(num(p, "limit") ?? 20, 50) });
        return jsonResult({ ok: true, messages: (r?.messages ?? r?.results ?? []).map(view) });
      }
      case "edit": {
        const messageId = str(p, "messageId", "id");
        const text = str(p, "message", "text", "content", "newText");
        if (!messageId || !text) throw new Error("edit needs messageId and the new message text.");
        await c.call("edit_message", { message_id: messageId, content: text });
        return jsonResult({ ok: true, messageId, edited: true });
      }
      case "delete":
      case "unsend": {
        const messageId = str(p, "messageId", "id");
        if (!messageId) throw new Error(`${action} needs messageId.`);
        await c.call("delete_message", { message_id: messageId });
        return jsonResult({ ok: true, messageId, deleted: true });
      }
      case "pin":
      case "unpin": {
        const messageId = str(p, "messageId", "id");
        if (!messageId) throw new Error(`${action} needs messageId.`);
        await c.call("pin_message", { message_id: messageId, ...action === "unpin" ? { unpin: true } : {} });
        return jsonResult({ ok: true, messageId, pinned: action === "pin" });
      }
      case "list-pins": {
        const r = await c.call("read_messages", { chat_id: chatId, limit: 100 });
        return jsonResult({ ok: true, pinned: (r?.messages ?? []).filter((m) => m?.pinned).map(view), note: "From the last 100 messages." });
      }
      case "poll": {
        const question = str(p, "pollQuestion", "question");
        const options = list(p, "pollOption", "pollOptions", "options", "answers");
        if (!question || options.length < 2) throw new Error("poll needs pollQuestion and at least two pollOption values.");
        const ends = endsAfter(num(p, "pollDurationHours", "durationHours"));
        const multi = p.pollMulti ?? p.poll_multi ?? p.allowMultiselect ?? p.multiple;
        const r = await c.call("create_poll", {
          chat_id: chatId,
          question: question.slice(0, 300),
          options: options.slice(0, 10),
          ...multi === true || multi === "true" ? { multiple: true } : {},
          ...ends ? { ends_after: ends } : {}
        });
        return jsonResult({ ok: true, messageId: r?.message?.id ?? r?.id, ...options.length > 10 ? { note: "BlueChatBox polls take up to 10 options; extra ones were dropped." } : {} });
      }
      case "poll-vote": {
        const pollId = str(p, "pollId", "messageId", "message_id");
        if (!pollId) throw new Error("poll-vote needs pollId (the poll message's id; read shows it).");
        const ids = [...list(p, "pollOptionIds"), ...list(p, "pollOptionIndexes")].map(Number);
        for (const v of [num(p, "pollOptionId"), num(p, "pollOptionIndex")]) if (v) ids.push(v);
        const optionIds = [...new Set(ids.filter((n) => Number.isInteger(n) && n >= 1 && n <= 10))];
        if (!optionIds.length) throw new Error("poll-vote needs pollOptionIndex (1-based) or pollOptionIds.");
        await c.call("vote_poll", { message_id: pollId, option_ids: optionIds });
        return jsonResult({ ok: true, voted: optionIds });
      }
    }
    throw new Error(`BlueChatBox does not support ${action}.`);
  }
};
export {
  bluechatboxActions
};
