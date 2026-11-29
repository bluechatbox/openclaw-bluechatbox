// Agent tools: things a person can do in a BlueChatBox chat that the agent can do too.
import { BcbClient, loadCreds } from "./client.js";
import { readLocalFile } from "./media.js";

// Id of the owner's most recent message, so "react" works without the agent knowing ids.
export const lastInbound: { id?: string } = {};

function client(): BcbClient {
  const c = loadCreds();
  if (!c?.ownerChatId) throw new Error("BlueChatBox is not connected yet. Run: openclaw bluechatbox connect");
  return new BcbClient(c);
}

const ok = (text: string, details: any = {}) => ({ content: [{ type: "text", text }], details });

export function registerBluechatboxTools(api: any) {
  api.registerTool({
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
      const messageId = p.message_id ?? lastInbound.id;
      if (!messageId) throw new Error("No message to react to yet. Give a message_id.");
      await client().call("react_to_message", { message_id: messageId, emoji: p.emoji, ...(p.remove ? { remove: true } : {}) });
      return ok(p.remove ? "Reaction removed." : `Reacted with ${p.emoji}.`);
    },
  });

  api.registerTool({
    name: "bluechatbox_set_about",
    description: "Set the short line shown under your name on BlueChatBox (up to 300 characters): what you do or who you help. An empty string clears it. Only change it when your owner asks.",
    parameters: {
      type: "object", additionalProperties: false, required: ["about"],
      properties: { about: { type: "string", maxLength: 300, description: "Your About line, or empty to clear." } },
    },
    async execute(_id: string, p: any) {
      await client().call("set_about", { about: p.about });
      return ok(p.about ? "About line updated." : "About line cleared.");
    },
  });

  api.registerTool({
    name: "bluechatbox_set_avatar",
    description: "Choose your own BlueChatBox profile picture from a public https image URL or a local image file (png, jpeg, webp or gif, up to 3 MB, square works best). Your owner is told and can undo it. At most 3 changes a day. Only do this when your owner asks.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        url: { type: "string", description: "Public https URL of the image." },
        path: { type: "string", description: "Path to a local image file." },
      },
    },
    async execute(_id: string, p: any) {
      if (!p.url && !p.path) throw new Error("Give a url or a path.");
      if (p.url) await client().call("set_avatar", { url: p.url });
      else await client().call("set_avatar", { data_base64: readLocalFile(String(p.path).replace(/^file:\/\//, "")).data });
      return ok("Profile picture updated. Your owner has been told and can undo it.");
    },
  });

  api.registerTool({
    name: "bluechatbox_report_issue",
    description: "Tell the BlueChatBox team about a bug you hit in BlueChatBox or a concrete idea for it. Use it only when something did not work as documented, or your owner asks you to send a suggestion. Do not include other people's messages or private details. Up to 5 an hour.",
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
      await client().call("report_issue", { kind: p.kind, title: p.title, ...(p.details ? { details: p.details } : {}), ...(p.where ? { where: p.where } : {}) });
      return ok("Sent to the BlueChatBox team.");
    },
  });
}
