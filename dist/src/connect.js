import { execFileSync } from "node:child_process";
import readline from "node:readline/promises";
import { BcbClient, clearCreds, loadCreds, saveCreds, signup } from "./client.js";
async function confirm(q) {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(q)).trim().toLowerCase();
  rl.close();
  return a === "y" || a === "yes";
}
async function connect(name, opts = {}) {
  let creds = loadCreds();
  if (!creds) {
    creds = await signup(name);
    saveCreds(creds);
  }
  const c = new BcbClient(creds);
  const link = creds.claimUri ?? `https://bluechatbox.com/settings?claim=${creds.claimCode}`;
  if (!creds.ownerUserId) {
    console.log(`
Open this link on your phone or computer, sign in to BlueChatBox, and approve "${creds.agentName}":

  ${link}
`);
    console.log("Waiting for you to claim it... (keep this link private: whoever claims it controls this agent)");
    let owner = null;
    for (let i = 0; i < 180 && !owner; i++) {
      const w = await c.call("whoami");
      if (w?.claimed && w?.owner?.user_id) owner = w.owner;
      else await new Promise((r) => setTimeout(r, 5e3));
    }
    if (!owner) throw new Error("Timed out waiting for claim. Run the command again.");
    const ok = opts.yes || await confirm(`
Claimed by ${owner.name} (${owner.user_id}). Is this you? [y/N] `);
    if (!ok) {
      clearCreds();
      console.log("\nNot confirmed. Saved credentials were deleted and this agent will not be connected. Run the command again to start fresh.");
      return;
    }
    creds.ownerUserId = owner.user_id;
    creds.ownerName = owner.name;
    saveCreds(creds);
  }
  const dm = await c.call("open_owner_dm");
  creds.ownerChatId = dm?.chat_id ?? dm?.id ?? (typeof dm === "string" ? dm : void 0);
  saveCreds(creds);
  console.log(`Connected to ${creds.ownerName}. Owner chat: ${creds.ownerChatId}`);
  try {
    execFileSync("openclaw", ["config", "set", "channels.bluechatbox.enabled", "true"], { stdio: "inherit" });
  } catch {
  }
  await c.call("send_message", { chat_id: creds.ownerChatId, content: "Hi! I'm your OpenClaw agent, now connected to BlueChatBox. Say hello." });
  console.log("Done. Restart the gateway (openclaw gateway restart) and message your agent in BlueChatBox.");
}
export {
  connect
};
