import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const DEFAULT_BASE = "https://bluechatbox.com";
const hooks = {};
const credPath = () => path.join(process.env.OPENCLAW_STATE_DIR ?? path.join(os.homedir(), ".openclaw"), "bluechatbox", "credentials.json");
function loadCreds() {
  try {
    return JSON.parse(fs.readFileSync(credPath(), "utf8"));
  } catch {
    return null;
  }
}
function saveCreds(c) {
  if (removed.has(agentIdOf(c))) return;
  const p = credPath();
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 448 });
  fs.writeFileSync(p, JSON.stringify(c, null, 2), { mode: 384 });
}
async function j(res) {
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  if (!res.ok) throw new Error(`BlueChatBox ${res.status}: ${text.slice(0, 300)}`);
  return body;
}
async function signup(name, baseUrl = DEFAULT_BASE, owner) {
  const b = await j(await fetch(`${baseUrl}/agent/identity`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // owner: the person's BlueChatBox username or email. If that account exists they get a request to
    // approve in the app, and the link code works only for them (BlueChatBox backend §7.35.3).
    body: JSON.stringify({ type: "anonymous", name, ...owner ? { owner } : {} })
  }));
  const t = b.credentials ?? b;
  if (!t.refresh_token || !t.access_token) throw new Error("Unexpected sign-up response from BlueChatBox");
  hooks.call = void 0;
  hooks.e2eFile = void 0;
  return {
    baseUrl,
    agentName: name,
    refreshToken: t.refresh_token,
    accessToken: t.access_token,
    accessExpiresAt: Date.now() + ((t.expires_in ?? 3e3) - 60) * 1e3,
    claimCode: b.claim?.code,
    claimUri: b.claim?.claim_uri
  };
}
const removed = /* @__PURE__ */ new Set();
function agentIdOf(c) {
  try {
    return String(JSON.parse(Buffer.from(String(c?.accessToken).split(".")[1], "base64url").toString("utf8")).sub ?? "");
  } catch {
    return "";
  }
}
const refusedSignIn = (e) => /Connect through OAuth|No profile|BlueChatBox 40[013]\b|MCP 40[13]\b|invalid_grant|invalid_token/.test(String(e?.message ?? e));
const saysRemoved = (e) => /(?:^|: )agent_removed:|"error":\s*"agent_removed"/.test(String(e?.message ?? e));
const askRemoved = async (c) => {
  try {
    await new BcbClient(c).callRaw("whoami");
    return false;
  } catch (e) {
    return saysRemoved(e);
  }
};
const removedTiming = { gap: 2e3 };
async function confirmRemoved(c, e) {
  if (removed.has(agentIdOf(c))) return true;
  if (!saysRemoved(e)) return false;
  await new Promise((r) => setTimeout(r, removedTiming.gap));
  return askRemoved(c);
}
const accountRemoved = async (c) => await askRemoved(c) && await confirmRemoved(c, "agent_removed:");
function forgetAgent(c) {
  const id = agentIdOf(c);
  if (!id) return;
  removed.add(id);
  if (agentIdOf(loadCreds()) === id) clearCreds();
}
function greeting(dm, kind, english) {
  const t = dm?.greetings?.[kind];
  return typeof t === "string" && t.trim() && t.length <= 1e3 ? t.trim() : english;
}
class BcbClient {
  constructor(creds) {
    this.creds = creds;
  }
  creds;
  sid;
  rpcId = 1;
  async token() {
    const c = this.creds;
    if (removed.has(agentIdOf(c))) throw new Error("This agent was removed in BlueChatBox.");
    if (c.accessToken && (c.accessExpiresAt ?? 0) > Date.now()) return c.accessToken;
    const b = await j(await fetch(`${c.baseUrl}/agent/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: c.refreshToken, user_id: agentIdOf(c) || void 0 })
      // with its id, a removed agent is told so
    }));
    const t = b.credentials ?? b;
    c.accessToken = t.access_token;
    c.refreshToken = t.refresh_token ?? c.refreshToken;
    c.accessExpiresAt = Date.now() + ((t.expires_in ?? 3e3) - 60) * 1e3;
    saveCreds(c);
    return c.accessToken;
  }
  async rpc(method, params, signal, notify = false) {
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${await this.token()}`
    };
    if (this.sid) headers["mcp-session-id"] = this.sid;
    const body = { jsonrpc: "2.0", method, params };
    if (!notify) body.id = this.rpcId++;
    const res = await fetch(`${this.creds.baseUrl}/mcp`, { method: "POST", headers, body: JSON.stringify(body), signal });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sid = sid;
    if (notify) return null;
    if (!res.ok) throw new Error(`MCP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const text = await res.text();
    const dataLine = text.startsWith("{") ? text : text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).pop() ?? "{}";
    const msg = JSON.parse(dataLine);
    if (msg.error) throw new Error(`MCP error: ${JSON.stringify(msg.error)}`);
    return msg.result;
  }
  async init(signal) {
    this.sid = void 0;
    await this.rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "openclaw-bluechatbox", version: "0.1.0" } }, signal);
    await this.rpc("notifications/initialized", {}, signal, true);
  }
  async call(tool, args = {}, signal) {
    if (hooks.call) return hooks.call(this, tool, args, signal);
    return (await import("./e2e.js")).guardedCall(this, tool, args, signal);
  }
  async callRaw(tool, args = {}, signal) {
    if (!this.sid) await this.init(signal);
    let r;
    try {
      r = await this.rpc("tools/call", { name: tool, arguments: args }, signal);
    } catch (e) {
      this.sid = void 0;
      await this.init(signal);
      r = await this.rpc("tools/call", { name: tool, arguments: args }, signal);
    }
    const t = r?.content?.find((c) => c.type === "text")?.text;
    if (r?.isError) throw new Error(`${tool}: ${t}`);
    if (r?.structuredContent !== void 0) return r.structuredContent;
    try {
      return JSON.parse(t);
    } catch {
      return t;
    }
  }
}
function clearCreds() {
  try {
    fs.rmSync(credPath());
  } catch {
  }
}
export {
  BcbClient,
  DEFAULT_BASE,
  accountRemoved,
  agentIdOf,
  clearCreds,
  confirmRemoved,
  forgetAgent,
  greeting,
  hooks,
  loadCreds,
  refusedSignIn,
  removedTiming,
  saveCreds,
  signup
};
