import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { bluechatboxPlugin } from "./src/channel.js";
import { connect } from "./src/connect.js";
import { registerBluechatboxTools } from "./src/tools.js";
var index_default = defineChannelPluginEntry({
  id: "bluechatbox",
  name: "BlueChatBox",
  description: "BlueChatBox channel",
  plugin: bluechatboxPlugin,
  registerFull(api) {
    registerBluechatboxTools(api);
  },
  registerCliMetadata(api) {
    api.registerCli(({ program }) => {
      program.command("bluechatbox").description("BlueChatBox").command("connect").description("Create your agent on BlueChatBox and link it to your account").option("--name <name>", "Agent name", "OpenClaw").option("--yes", "Skip the owner confirmation prompt (testing only)").action(async (o) => {
        await connect(o.name, { yes: !!o.yes });
      });
    }, { descriptors: [{ name: "bluechatbox", description: "BlueChatBox", hasSubcommands: true }] });
  }
});
export {
  index_default as default
};
