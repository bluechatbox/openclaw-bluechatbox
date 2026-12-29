import { execFileSync } from "node:child_process";
import readline from "node:readline/promises";
import { accountRemoved, BcbClient, clearCreds, confirmRemoved, forgetAgent, greeting, loadCreds, refusedSignIn, saveCreds, signup } from "./client.js";

async function confirm(q: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(q)).trim().toLowerCase(); rl.close();
  return a === "y" || a === "yes";
}

async function ask(q: string): Promise<string> {
  if (!process.stdin.isTTY) return "";
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(q)).trim(); rl.close();
  return a;
}

export async function connect(name: string, opts: { yes?: boolean; owner?: string } = {}) {
  let creds = loadCreds();
  let owner = "";
  if (creds && await accountRemoved(creds)) {
    console.log(`"${creds.agentName}" was removed in BlueChatBox. Connecting a new agent.`);
    forgetAgent(creds); creds = null;
  }
  if (!creds) {
    // Naming yourself means you approve the agent from a notification, and nobody else can link it.
    owner = (opts.owner ?? await ask("Your BlueChatBox username or email (press Enter if you don't have an account yet): ")).trim();
    creds = await signup(name, undefined, owner || undefined); (creds as any).viaOwner = !!owner; saveCreds(creds);
  }
  const c = new BcbClient(creds);
  const link = creds.claimUri ?? `https://bluechatbox.com/settings?claim=${creds.claimCode}`;
  if (!creds.ownerUserId) {
    // A rerun with saved credentials still knows the owner was named (they approve from a notification).
    if (owner || (creds as any).viaOwner) {
      console.log(`\nCheck your phone: approve "${creds.agentName}" in BlueChatBox (a notification, and a request at the top of Chats).`);
      console.log(`If nothing arrives within a minute, open this link instead (it works only for your account):\n\n  ${link}\n`);
    } else {
      console.log(`\nOpen this link on your phone or computer, sign in to BlueChatBox, and approve "${creds.agentName}":\n\n  ${link}\n`);
      console.log("Waiting for you to claim it. Opening the link (or typing the code in BlueChatBox under Settings → AI Agents) is the only step.");
      console.log("Keep this link private: whoever claims it controls this agent.");
    }
    let claimedBy: any = null;
    for (let i = 0; i < 180 && !claimedBy; i++) {
      const w: any = await c.call("whoami");
      if (w?.claimed && w?.owner?.user_id) claimedBy = w.owner;
      else await new Promise(r => setTimeout(r, 5000));
    }
    if (!claimedBy) throw new Error("Timed out waiting for claim. Run the command again.");
    const ok = opts.yes || await confirm(`\nClaimed by ${claimedBy.name} (${claimedBy.user_id}). Is this you? [y/N] `);
    if (!ok) {
      clearCreds();
      console.log("\nNot confirmed. Saved credentials were deleted and this agent will not be connected. Run the command again to start fresh.");
      return;
    }
    creds.ownerUserId = claimedBy.user_id; creds.ownerName = claimedBy.name; saveCreds(creds);
  }
  const dm: any = await c.call("open_owner_dm");
  creds.ownerChatId = dm?.chat_id ?? dm?.id ?? (typeof dm === "string" ? dm : undefined);
  // A new chat, read from its beginning: what the owner writes before the first start is answered, not skipped.
  if (creds.ownerChatId && !Object.keys(creds.cursors ?? {}).length) creds.cursors = { [creds.ownerChatId]: 0 };
  saveCreds(creds);
  console.log(`Connected to ${creds.ownerName}. Owner chat: ${creds.ownerChatId}`);
  try { execFileSync("openclaw", ["config", "set", "channels.bluechatbox.enabled", "true"], { stdio: "ignore" }); } catch {}
  // OpenClaw only lets its listed owner run commands such as /login. If no owner is listed yet, list this chat.
  try {
    let cur = "";
    try { cur = execFileSync("openclaw", ["config", "get", "commands.ownerAllowFrom"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch {}
    let owners: unknown = null;
    try { owners = JSON.parse(cur); } catch {}
    const listed = Array.isArray(owners) && owners.length ? owners : [], mine = `bluechatbox:${creds.ownerChatId}`;
    // Nobody listed yet, or only the chat of an agent connected here before: this chat is the owner's now.
    if ((!listed.length && !/^\[\s*"/.test(cur)) || (listed.length && !listed.includes(mine) && listed.every(x => /^bluechatbox:/.test(String(x))))) {
      execFileSync("openclaw", ["config", "set", "commands.ownerAllowFrom", JSON.stringify([...listed, mine]), "--strict-json"], { stdio: "ignore" });
      console.log("You are now listed as the owner of this OpenClaw (commands.ownerAllowFrom), so commands like /login work from BlueChatBox.");
    }
  } catch {}
  try { await c.call("send_message", { chat_id: creds.ownerChatId, content: greeting(dm, "plain", "Hi! I'm your OpenClaw agent, now connected to BlueChatBox. What can I help you with?") }); } catch {}
  console.log("Done. If the OpenClaw gateway is running, restart it (openclaw gateway restart); otherwise start it. Then message your agent in BlueChatBox.");
}

// Is this agent connected, and does BlueChatBox still accept its sign-in?
export async function status() {
  const creds = loadCreds();
  if (!creds) { console.log("Not connected. Run: openclaw bluechatbox connect"); return; }
  console.log(`Agent: ${creds.agentName}`);
  console.log(`Owner: ${creds.ownerName ?? (creds.ownerUserId ? creds.ownerUserId : "not claimed yet")}`);
  console.log(`Owner chat: ${creds.ownerChatId ? "open" : "not open yet"}`);
  try {
    const w: any = await new BcbClient(creds).call("whoami");
    console.log(`BlueChatBox: reachable, signed in as ${w?.name ?? creds.agentName}${w?.claimed ? "" : " (not claimed yet)"}`);
  } catch (e: any) {
    if (await confirmRemoved(creds, e)) { console.log("BlueChatBox: this agent was removed. To connect again, run: openclaw bluechatbox connect"); return; }
    console.log(`BlueChatBox: could not sign in (${String(e?.message ?? e).slice(0, 160)})`);
    if (refusedSignIn(e)) console.log("If you removed this agent in BlueChatBox, run: openclaw bluechatbox disconnect, then: openclaw bluechatbox connect");
  }
  console.log("The OpenClaw gateway must be running for your agent to answer messages.");
}

// Forget this agent on this computer. The agent account stays on BlueChatBox; the owner can remove it
// from Settings → AI Agents.
export async function disconnect(opts: { yes?: boolean } = {}) {
  const creds = loadCreds();
  if (!creds) { console.log("Nothing to disconnect."); return; }
  const ok = opts.yes || await confirm(`Disconnect "${creds.agentName}" from BlueChatBox on this computer? [y/N] `);
  if (!ok) { console.log("Cancelled."); return; }
  clearCreds();
  try { execFileSync("openclaw", ["config", "set", "channels.bluechatbox.enabled", "false"], { stdio: "ignore" }); } catch {}
  console.log("Disconnected. Restart the gateway (openclaw gateway restart). To remove the agent from BlueChatBox, use Settings → AI Agents → Remove Agent. Run `openclaw bluechatbox connect` to start again.");
}
