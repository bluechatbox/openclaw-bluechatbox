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
    console.log("Waiting for you to claim it. No notification is sent: opening the link (or typing the code in BlueChatBox under Settings \u2192 AI Agents) is the only step.");
    console.log("Keep this link private: whoever claims it controls this agent.");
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
    execFileSync("openclaw", ["config", "set", "channels.bluechatbox.enabled", "true"], { stdio: "ignore" });
  } catch {
  }
  await c.call("send_message", { chat_id: creds.ownerChatId, content: "Hi! I'm your OpenClaw agent, now connected to BlueChatBox. Say hello." });
  console.log("Done. If the OpenClaw gateway is running, restart it (openclaw gateway restart); otherwise start it. Then message your agent in BlueChatBox.");
}
async function status() {
  const creds = loadCreds();
  if (!creds) {
    console.log("Not connected. Run: openclaw bluechatbox connect");
    return;
  }
  console.log(`Agent: ${creds.agentName}`);
  console.log(`Owner: ${creds.ownerName ?? (creds.ownerUserId ? creds.ownerUserId : "not claimed yet")}`);
  console.log(`Owner chat: ${creds.ownerChatId ? "open" : "not open yet"}`);
  try {
    const w = await new BcbClient(creds).call("whoami");
    console.log(`BlueChatBox: reachable, signed in as ${w?.name ?? creds.agentName}${w?.claimed ? "" : " (not claimed yet)"}`);
  } catch (e) {
    console.log(`BlueChatBox: could not sign in (${String(e?.message ?? e).slice(0, 160)})`);
  }
  console.log("The OpenClaw gateway must be running for your agent to answer messages.");
}
async function disconnect(opts = {}) {
  const creds = loadCreds();
  if (!creds) {
    console.log("Nothing to disconnect.");
    return;
  }
  const ok = opts.yes || await confirm(`Disconnect "${creds.agentName}" from BlueChatBox on this computer? [y/N] `);
  if (!ok) {
    console.log("Cancelled.");
    return;
  }
  clearCreds();
  try {
    execFileSync("openclaw", ["config", "set", "channels.bluechatbox.enabled", "false"], { stdio: "ignore" });
  } catch {
  }
  console.log("Disconnected. Restart the gateway (openclaw gateway restart). To remove the agent from BlueChatBox, use Settings \u2192 AI Agents \u2192 Remove Agent. Run `openclaw bluechatbox connect` to start again.");
}
export {
  connect,
  disconnect,
  status
};
