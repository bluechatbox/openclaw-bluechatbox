import { execFileSync } from "node:child_process";
import readline from "node:readline/promises";
import { accountRemoved, BcbClient, clearCreds, confirmRemoved, forgetAgent, greeting, loadCreds, refusedSignIn, saveCreds, signup } from "./client.js";
async function confirm(q) {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(q)).trim().toLowerCase();
  rl.close();
  return a === "y" || a === "yes";
}
async function ask(q) {
  if (!process.stdin.isTTY) return "";
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(q)).trim();
  rl.close();
  return a;
}
async function yesPlease(q) {
  return !!process.stdin.isTTY && /^(y|yes|)$/i.test(await ask(q));
}
async function showQr(link) {
  if (!process.stdout.isTTY || (process.stdout.columns || 80) < 50) return;
  try {
    const { renderQrTerminal } = await import("openclaw/plugin-sdk/media-runtime");
    console.log(await renderQrTerminal(link, { small: true }));
  } catch {
  }
}
const waits = { step: 500, first: 1e4, more: 2e4, reload: 3e4, restart: 9e4 };
async function answering(ms) {
  for (const end = Date.now() + ms; ; ) {
    const c = loadCreds();
    if (c?.ownerChatId && !c.hello) return true;
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, waits.step));
  }
}
const openclaw = (args, show = false) => execFileSync("openclaw", args, { encoding: "utf8", timeout: 6e5, stdio: show ? "inherit" : ["ignore", "pipe", "ignore"] }) ?? "";
async function bringUp() {
  console.log("Waiting for your agent to come online...");
  if (await answering(waits.first)) return true;
  let running = false, service = false, off = false;
  try {
    const j = JSON.parse(openclaw(["gateway", "status", "--json"])), s = j?.service, args = s?.command?.programArguments ?? [];
    const port = s?.command?.environment?.OPENCLAW_GATEWAY_PORT ?? args[args.indexOf("--port") + 1 || args.length];
    service = !!s?.loaded && (!port || !j?.gateway?.port || Number(port) === Number(j.gateway.port));
    off = j?.rpc?.ok === false && j.rpc.connectFailure?.kind === "unreachable";
    running = !off && service && s?.runtime?.status === "running";
  } catch {
  }
  if (!off) {
    if (await answering(waits.more)) return true;
    try {
      openclaw(["plugins", "reload", "bluechatbox"]);
      if (await answering(waits.reload)) return true;
    } catch {
    }
  }
  if (running) {
    if (await yesPlease("OpenClaw needs a restart before your agent can answer. Running work gets time to finish first. Restart now? [Y/n] ")) {
      try {
        openclaw(["gateway", "restart", "--safe"], true);
        if (await answering(waits.restart)) return true;
      } catch {
      }
    }
    console.log("\nOne step left: restart OpenClaw with `openclaw gateway restart --safe`. Your agent then says hello in BlueChatBox.");
  } else if (service) {
    if (await yesPlease("OpenClaw's gateway isn't running. Start it now, so your agent can answer? [Y/n] ")) {
      try {
        openclaw(["gateway", "start"], true);
        if (await answering(waits.restart)) return true;
      } catch {
      }
    }
    console.log("\nOne step left: start OpenClaw with `openclaw gateway start`. Your agent then says hello in BlueChatBox.");
  } else console.log("\nOne step left: start OpenClaw with `openclaw gateway` (if it's already running, stop it and start it again). Your agent then says hello in BlueChatBox.");
  return false;
}
async function connect(name, opts = {}) {
  let creds = loadCreds();
  let owner = "";
  if (creds && await accountRemoved(creds)) {
    console.log(`"${creds.agentName}" was removed in BlueChatBox. Connecting a new agent.`);
    forgetAgent(creds);
    creds = null;
  }
  if (!creds) {
    owner = (opts.owner ?? await ask("Your BlueChatBox username or email (press Enter if you don't have an account yet): ")).trim();
    creds = await signup(name, void 0, owner || void 0);
    creds.viaOwner = !!owner;
    saveCreds(creds);
  }
  const before = !!creds.ownerChatId && !creds.hello;
  const c = new BcbClient(creds);
  const link = creds.claimUri ?? `https://bluechatbox.com/settings?claim=${creds.claimCode}`;
  if (!creds.ownerUserId) {
    if (owner || creds.viaOwner) {
      console.log(`
Check your phone: approve "${creds.agentName}" in BlueChatBox (a notification, and a request at the top of Chats).`);
      console.log(`If nothing arrives within a minute, open this link instead (it works only for your account):

  ${link}
`);
    } else {
      console.log(`
Open this link on your phone or computer, sign in to BlueChatBox, and approve "${creds.agentName}":

  ${link}
`);
      await showQr(link);
      console.log("Waiting for you. Scan the code with your phone's camera, open the link, or type the code in BlueChatBox under Settings \u2192 AI Agents.");
      console.log("Keep this link private: whoever claims it controls this agent.");
    }
    let claimedBy = null;
    for (let i = 0; i < 180 && !claimedBy; i++) {
      const w = await c.call("whoami");
      if (w?.claimed && w?.owner?.user_id) claimedBy = w.owner;
      else await new Promise((r) => setTimeout(r, 5e3));
    }
    if (!claimedBy) throw new Error("Timed out waiting for claim. Run the command again.");
    const ok = opts.yes || await confirm(`
Claimed by ${claimedBy.name} (${claimedBy.user_id}). Is this you? [y/N] `);
    if (!ok) {
      clearCreds();
      console.log("\nNot confirmed. Saved credentials were deleted and this agent will not be connected. Run the command again to start fresh.");
      return;
    }
    creds.ownerUserId = claimedBy.user_id;
    creds.ownerName = claimedBy.name;
    saveCreds(creds);
  }
  const dm = await c.call("open_owner_dm");
  creds.ownerChatId = dm?.chat_id ?? dm?.id ?? (typeof dm === "string" ? dm : void 0);
  if (creds.ownerChatId && !Object.keys(creds.cursors ?? {}).length) creds.cursors = { [creds.ownerChatId]: 0 };
  if (!before) creds.hello = greeting(dm, "plain", "Hi! I'm your OpenClaw agent, now connected to BlueChatBox. What can I help you with?");
  saveCreds(creds);
  console.log(`Connected to ${creds.ownerName}.`);
  try {
    let cur = "";
    try {
      cur = execFileSync("openclaw", ["config", "get", "commands.ownerAllowFrom"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
    }
    let owners = null;
    try {
      owners = JSON.parse(cur);
    } catch {
    }
    const listed = Array.isArray(owners) && owners.length ? owners : [], mine = `bluechatbox:${creds.ownerChatId}`;
    if (!listed.length && !/^\[\s*"/.test(cur) || listed.length && !listed.includes(mine) && listed.every((x) => /^bluechatbox:/.test(String(x)))) {
      execFileSync("openclaw", ["config", "set", "commands.ownerAllowFrom", JSON.stringify([...listed, mine]), "--strict-json"], { stdio: "ignore" });
      console.log("You are now listed as the owner of this OpenClaw (commands.ownerAllowFrom), so commands like /login work from BlueChatBox.");
    }
  } catch {
  }
  try {
    execFileSync("openclaw", ["config", "set", "channels.bluechatbox.enabled", "true"], { stdio: "ignore" });
  } catch {
  }
  if (before) {
    console.log("This agent was already connected. If it doesn't answer, run: openclaw gateway restart --safe");
    return;
  }
  if (await bringUp()) console.log(`
Done. "${creds.agentName}" just said hello in BlueChatBox and is ready to answer.`);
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
    if (await confirmRemoved(creds, e)) {
      console.log("BlueChatBox: this agent was removed. To connect again, run: openclaw bluechatbox connect");
      return;
    }
    console.log(`BlueChatBox: could not sign in (${String(e?.message ?? e).slice(0, 160)})`);
    if (refusedSignIn(e)) console.log("If you removed this agent in BlueChatBox, run: openclaw bluechatbox disconnect, then: openclaw bluechatbox connect");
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
  status,
  waits
};
