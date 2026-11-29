import { defineSetupPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { bluechatboxPlugin } from "./src/channel.js";
export default defineSetupPluginEntry(bluechatboxPlugin as any);
