import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { bluechatboxPlugin, noteModelCall } from "./src/channel.js";
import { connect, status, disconnect } from "./src/connect.js";
import { registerBluechatboxTools } from "./src/tools.js";
import { gate } from "./src/groups.js";

export default defineChannelPluginEntry({
  id: "bluechatbox",
  name: "BlueChatBox",
  description: "BlueChatBox channel",
  plugin: bluechatboxPlugin,
  registerFull(api: any) {
    registerBluechatboxTools(api);
    // Groups: a tool call in a turn someone other than the owner started asks the owner first (ask_owner).
    if (typeof api.on === "function") api.on("before_tool_call", (event: any, ctx: any) => gate(event, ctx), { timeoutMs: 12000 });
    if (typeof api.on === "function") try { api.on("model_call_started", (_event: any, ctx: any) => noteModelCall(ctx)); } catch {}   // an older OpenClaw may not know it
  },
  registerCliMetadata(api: any) {
    api.registerCli(({ program }: any) => {
      const bcb = program.command("bluechatbox").description("BlueChatBox");
      bcb.command("connect").description("Create your agent on BlueChatBox and link it to your account")
        .option("--name <name>", "Agent name", "OpenClaw")
        .option("--owner <username-or-email>", "Your BlueChatBox username or email: you approve the agent from a notification")
        .option("--yes", "Skip the owner confirmation prompt (testing only)")
        .action(async (o: any) => { await connect(o.name, { yes: !!o.yes, owner: o.owner }); });
      bcb.command("status").description("Show whether your agent is connected to BlueChatBox")
        .action(async () => { await status(); });
      bcb.command("encryption").description("End-to-end encryption on this computer")
        .command("accept-off").description("Accept that encryption was turned off when your app couldn't send its signed confirmation")
        .action(async () => { (await import("./src/e2e.js")).acceptOffLocally(); console.log("Done. If BlueChatBox shows encryption as off for your agent, it will send unencrypted again from its next message."); });
      bcb.command("disconnect").description("Forget this agent's BlueChatBox sign-in on this computer")
        .option("--yes", "Do not ask for confirmation")
        .action(async (o: any) => { await disconnect({ yes: !!o.yes }); });
    }, { descriptors: [{ name: "bluechatbox", description: "BlueChatBox", hasSubcommands: true }] });
  },
} as any);
