import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { bluechatboxPlugin, noteModelCall } from "./src/channel.js";
import { connect, status, disconnect } from "./src/connect.js";
import { registerBluechatboxTools } from "./src/tools.js";
import { gate } from "./src/groups.js";
var index_default = defineChannelPluginEntry({
  id: "bluechatbox",
  name: "BlueChatBox",
  description: "BlueChatBox channel",
  plugin: bluechatboxPlugin,
  registerFull(api) {
    registerBluechatboxTools(api);
    if (typeof api.on === "function") api.on("before_tool_call", (event, ctx) => gate(event, ctx), { timeoutMs: 12e3 });
    if (typeof api.on === "function") try {
      api.on("model_call_started", (_event, ctx) => noteModelCall(ctx));
    } catch {
    }
  },
  registerCliMetadata(api) {
    api.registerCli(({ program }) => {
      const bcb = program.command("bluechatbox").description("BlueChatBox");
      bcb.command("connect").description("Create your agent on BlueChatBox and link it to your account").option("--name <name>", "Agent name", "OpenClaw").option("--owner <username-or-email>", "Your BlueChatBox username or email: you approve the agent from a notification").option("--yes", "Skip the owner confirmation prompt (testing only)").action(async (o) => {
        await connect(o.name, { yes: !!o.yes, owner: o.owner });
      });
      bcb.command("status").description("Show whether your agent is connected to BlueChatBox").action(async () => {
        await status();
      });
      bcb.command("encryption").description("End-to-end encryption on this computer").command("accept-off").description("Accept that encryption was turned off when your app couldn't send its signed confirmation").action(async () => {
        (await import("./src/e2e.js")).acceptOffLocally();
        console.log("Done. If BlueChatBox shows encryption as off for your agent, it will send unencrypted again from its next message.");
      });
      bcb.command("disconnect").description("Forget this agent's BlueChatBox sign-in on this computer").option("--yes", "Do not ask for confirmation").action(async (o) => {
        await disconnect({ yes: !!o.yes });
      });
    }, { descriptors: [{ name: "bluechatbox", description: "BlueChatBox", hasSubcommands: true }] });
  }
});
export {
  index_default as default
};
