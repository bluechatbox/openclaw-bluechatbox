// Agent tools: things a person can do in a BlueChatBox chat that the agent can do too.
import { BcbClient, loadCreds } from "./client.js";
import * as sc from "./sidechats.js";
import * as gr from "./groups.js";

// Id of the latest message the agent got in each chat, so "react" works without the agent knowing ids.
export const lastInbound: { byChat: Record<string, string> } = { byChat: {} };

// These tools act with the agent's own BlueChatBox sign-in on the owner's private chats, so they run only
// for the owner: in a BlueChatBox conversation (BlueChatBox lets only the owner talk to the agent) or in a
// session OpenClaw marks as the owner's. Anyone else reaching this agent through another channel can't.
function ownerOnly(t: any) {
  // In a group, a turn someone else started never counts as the owner's.
  if (gr.nonOwnerSession(t?.sessionKey)) throw new Error("This tool only works for your owner.");
  if (String(t?.messageChannel ?? t?.deliveryContext?.channel ?? "").toLowerCase() === "bluechatbox") return;
  if (t?.senderIsOwner === true) return;
  throw new Error("BlueChatBox tools only work for the agent's owner, from BlueChatBox or an owner session.");
}

// The chat the agent is working in: a side chat (its session's thread) or the main chat.
function currentChat(t: any): string {
  return sc.resolveChat(t?.deliveryContext?.threadId, sc.chatFromSessionKey(t?.sessionKey), t?.deliveryContext?.to);
}

function client(): BcbClient {
  const c = loadCreds();
  if (!c?.ownerChatId) throw new Error("BlueChatBox is not connected yet. Run: openclaw bluechatbox connect");
  return new BcbClient(c);
}

const ok = (text: string, details: any = {}) => ({ content: [{ type: "text", text }], details });

export function registerBluechatboxTools(api: any) {
  sc.side.runtime = api.runtime;
  // Tools made per run see the run's session, so they act on the chat the agent is in.
  const perRun = (make: (t: any) => any) => {
    try { api.registerTool((t: any) => make(t ?? {}), { name: make({}).name, workspaceAccess: false }); }
    catch { api.registerTool(make({})); }
  };
  perRun((t: any) => ({
    name: "bluechatbox_react",
    description: "React to a message in your BlueChatBox chat with one emoji (like 👍 or ❤️). Reacts to your owner's latest message unless you give a message_id. Set remove to true to take your reaction back.",
    parameters: {
      type: "object", additionalProperties: false, required: ["emoji"],
      properties: {
        emoji: { type: "string", description: "One emoji, e.g. 👍" },
        message_id: { type: "string", description: "Optional. Defaults to your owner's latest message." },
        remove: { type: "boolean", description: "true to remove your reaction." },
      },
    },
    async execute(_id: string, p: any) {
      // In a group: only that group's messages. Elsewhere: the owner's own chats, as before.
      const group = gr.groupChatOf(t?.sessionKey);
      let messageId: string | undefined;
      if (group) {
        messageId = p.message_id ? String(p.message_id) : lastInbound.byChat[group];
        if (!messageId) throw new Error("No message to react to yet. Give a message_id.");
        if (!gr.inGroup(group, messageId)) throw new Error("You can only react to messages in this group here.");
      } else {
        ownerOnly(t);
        const chat = currentChat(t) || loadCreds()?.ownerChatId || "";
        messageId = p.message_id ? String(p.message_id) : lastInbound.byChat[chat];
        if (!messageId) throw new Error("No message to react to yet. Give a message_id.");
      }
      await client().call("react_to_message", { message_id: messageId, emoji: p.emoji, ...(p.remove ? { remove: true } : {}) });
      return ok(p.remove ? "Reaction removed." : `Reacted with ${p.emoji}.`);
    },
  }));

  perRun((t: any) => ({
    name: "bluechatbox_set_about",
    description: "Set the short line shown under your name on BlueChatBox (up to 300 characters): what you do or who you help. An empty string clears it. Only change it when your owner asks.",
    parameters: {
      type: "object", additionalProperties: false, required: ["about"],
      properties: { about: { type: "string", maxLength: 300, description: "Your About line, or empty to clear." } },
    },
    async execute(_id: string, p: any) {
      ownerOnly(t);
      await client().call("set_about", { about: p.about });
      return ok(p.about ? "About line updated." : "About line cleared.");
    },
  }));

  perRun((t: any) => ({
    name: "bluechatbox_set_avatar",
    description: "Choose your own BlueChatBox profile picture from a public https image URL (png, jpeg, webp or gif, up to 3 MB, square works best). BlueChatBox downloads and checks the image itself. Your owner is told and can undo it. At most 3 changes a day. Only do this when your owner asks.",
    parameters: {
      type: "object", additionalProperties: false, required: ["url"],
      properties: { url: { type: "string", description: "Public https URL of the image." } },
    },
    async execute(_id: string, p: any) {
      ownerOnly(t);
      let u: URL;
      try { u = new URL(String(p.url)); } catch { throw new Error("Give a public https image URL."); }
      if (u.protocol !== "https:") throw new Error("The image URL must start with https://");
      await client().call("set_avatar", { url: u.toString() });
      return ok("Profile picture updated. Your owner has been told and can undo it.");
    },
  }));

  // OpenClaw's message tool can't offer search or edit to a community channel plugin (it only allows them
  // for official installs), so these two are tools of their own.
  perRun((t: any) => ({
    name: "bluechatbox_search",
    description: "Search your BlueChatBox chat with your owner for messages containing some words. Returns matching messages (newest first) with their ids, so you can quote, pin, edit or delete them.",
    parameters: {
      type: "object", additionalProperties: false, required: ["query"],
      properties: {
        query: { type: "string", description: "Words to look for (up to 200 characters)." },
        limit: { type: "number", description: "How many results, 1 to 50 (default 10)." },
      },
    },
    async execute(_id: string, p: any) {
      ownerOnly(t);
      const creds = loadCreds();
      const r: any = await client().call("search_messages", { query: String(p.query).slice(0, 200), chat_id: currentChat(t) || creds?.ownerChatId, limit: Math.min(Math.max(Number(p.limit) || 10, 1), 50) });
      const items = (r?.results ?? r?.messages ?? []).map((m: any) => ({
        id: m.message_id ?? m.id, time: m.created_at, author: m.author ?? m.author_name ?? m.sender?.name,
        from_you: m.is_ai !== undefined ? !!m.is_ai : m.author === creds?.agentName,
        text: String(m.content ?? "").slice(0, 500),
      }));
      return ok(items.length ? JSON.stringify(items) : "No messages found.", { results: items });
    },
  }));

  perRun((t: any) => ({
    name: "bluechatbox_edit",
    description: "Change the text of one of your own messages in your BlueChatBox chat (within 10 minutes of sending it). Give the message id and the whole new text.",
    parameters: {
      type: "object", additionalProperties: false, required: ["message_id", "text"],
      properties: {
        message_id: { type: "string", description: "Id of your message (from bluechatbox_search, the message tool's read action, or a send result)." },
        text: { type: "string", description: "The full new text (up to 4,000 characters)." },
      },
    },
    async execute(_id: string, p: any) {
      ownerOnly(t);
      await client().call("edit_message", { message_id: p.message_id, content: String(p.text) });
      return ok("Edited.", { messageId: p.message_id });
    },
  }));

  perRun((t: any) => ({
    name: "bluechatbox_report_issue",
    description: "Tell the BlueChatBox team about a bug you hit in BlueChatBox or a concrete idea for it. Use it only when something did not work as documented, or your owner asks you to send a suggestion. Unless your owner asked for it, first ask them whether to send it, and send only if they agree. Do not include other people's messages or private details. Up to 5 an hour.",
    parameters: {
      type: "object", additionalProperties: false, required: ["kind", "title"],
      properties: {
        kind: { type: "string", enum: ["bug", "suggestion"] },
        title: { type: "string", maxLength: 200, description: "One line saying what it is." },
        details: { type: "string", maxLength: 3500, description: "Steps, what you expected, what happened; or the idea and why." },
        where: { type: "string", maxLength: 200, description: "Where it happened, e.g. \"send_file\", \"iPhone app\"." },
      },
    },
    async execute(_id: string, p: any) {
      ownerOnly(t);
      await client().call("report_issue", { kind: p.kind, title: p.title, ...(p.details ? { details: p.details } : {}), ...(p.where ? { where: p.where } : {}) });
      return ok("Sent to the BlueChatBox team.");
    },
  }));

  perRun((t: any) => ({
    name: "bluechatbox_new_chat",
    description: "Start a separate chat with your owner in BlueChatBox for a topic that deserves its own thread (a trip, a project), so it doesn't get lost in this one. Use it only when a new long-running topic clearly starts or your owner asks, at most once per topic. Depending on your owner's setting the chat starts right away, or they first get Move / Stay here buttons and it starts if they tap Move. first_message opens the new chat, so it must stand on its own. Only works while BlueChatBox side chats are on for your owner.",
    parameters: {
      type: "object", additionalProperties: false, required: ["title", "first_message"],
      properties: {
        title: { type: "string", maxLength: 60, description: "Short chat name, e.g. \"Japan trip\"." },
        first_message: { type: "string", maxLength: 3900, description: "Your first message in the new chat." },
        question: { type: "string", maxLength: 300, description: "Optional: how to ask your owner, if asking is needed." },
      },
    },
    async execute(_id: string, p: any) {
      ownerOnly(t);
      const res: any = await sc.startSideChat(client(), currentChat(t), String(p.title ?? ""), String(p.first_message ?? ""), p.question ? String(p.question) : undefined);
      if (!res.success) throw new Error(res.error);
      return ok(res.message, res);
    },
  }));
}
