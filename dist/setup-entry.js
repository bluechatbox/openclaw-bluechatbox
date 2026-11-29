import { defineSetupPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { bluechatboxPlugin } from "./src/channel.js";
var setup_entry_default = defineSetupPluginEntry(bluechatboxPlugin);
export {
  setup_entry_default as default
};
