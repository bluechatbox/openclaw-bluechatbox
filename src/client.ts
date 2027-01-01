// Minimal BlueChatBox agent client: REST identity/token + MCP (Streamable HTTP) tool calls.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_BASE = "https://bluechatbox.com";

export type Creds = {
  cursors?: Record<string, number>;
  reactionsAfter?: number;   // wait_for_messages reactions cursor
  // The owner message being answered, so a crash mid-reply is retried (at most twice) after a restart.
  inflight?: { id: string; tries: number };   // before 0.9.0: one message at a time
  inflights?: Record<string, number>;
  doneAhead?: Record<string, number[]>;   // messages answered while an earlier one in that chat still wasn't
  baseUrl: string;
  refreshToken: string;
  accessToken?: string;
  accessExpiresAt?: number;
  agentName: string;
  ownerChatId?: string;
  ownerUserId?: string;
  ownerName?: string;
  hello?: string;            // the first hello, until the gateway has sent it (see connect.ts)
  claimCode?: string;
  claimUri?: string;
  e2eDevice?: string;        // this install's end-to-end encryption device (see e2e.ts)
};

// Set by e2e.ts once end-to-end encryption is active: every tool call then goes through it, so
// messages to an encrypted chat are encrypted and incoming ones come back decrypted.
export const hooks: {
  call?: (c: BcbClient, tool: string, args: any, signal?: AbortSignal) => Promise<any>;
  // A file in an encrypted message: its decrypted bytes for the stand-in link media.ts found, or null for any other link.
  e2eFile?: (url: string, maxBytes: number, signal?: AbortSignal) => Promise<{ bytes: Buffer; mime?: string; name?: string } | null>;
} = {};

const credPath = () =>
  path.join(process.env.OPENCLAW_STATE_DIR ?? path.join(os.homedir(), ".openclaw"), "bluechatbox", "credentials.json");

export function loadCreds(): Creds | null {
  try { return JSON.parse(fs.readFileSync(credPath(), "utf8")); } catch { return null; }
}
export function saveCreds(c: Creds) {
  if (removed.has(agentIdOf(c))) return;
  const p = credPath();
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  fs.writeFileSync(p, JSON.stringify(c, null, 2), { mode: 0o600 });
}

async function j(res: Response) {
  const text = await res.text();
  let body: any; try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!res.ok) throw new Error(`BlueChatBox ${res.status}: ${text.slice(0, 300)}`);
  return body;
}

export async function signup(name: string, baseUrl = DEFAULT_BASE, owner?: string): Promise<Creds> {
  const b = await j(await fetch(`${baseUrl}/agent/identity`, {
    method: "POST", headers: { "content-type": "application/json" },
    // owner: the person's BlueChatBox username or email. If that account exists they get a request to
    // approve in the app, and the link code works only for them (BlueChatBox backend §7.35.3).
    body: JSON.stringify({ type: "anonymous", name, ...(owner ? { owner } : {}) }),
  }));
  const t = b.credentials ?? b;
  if (!t.refresh_token || !t.access_token) throw new Error("Unexpected sign-up response from BlueChatBox");
  hooks.call = undefined; hooks.e2eFile = undefined;   // a new agent: an earlier one's encryption isn't its
  return {
    baseUrl, agentName: name,
    refreshToken: t.refresh_token, accessToken: t.access_token,
    accessExpiresAt: Date.now() + ((t.expires_in ?? 3000) - 60) * 1000,
    claimCode: b.claim?.code, claimUri: b.claim?.claim_uri,
  };
}

// ---- An agent its owner removed --------------------------------------------------------------------
// The owner can remove the agent in BlueChatBox, which deletes its account. The saved sign-in is given up only when
// BlueChatBox says so in plain words ("agent_removed"), twice in a row: a short outage or a refused sign-in is not enough.
const removed = new Set<string>();   // agents given up here: nothing saves or uses their sign-in again

/** The agent's account id, from its access token ("" if there is none to read). */
export function agentIdOf(c?: Creds | null): string {
  try { return String(JSON.parse(Buffer.from(String(c?.accessToken).split(".")[1], "base64url").toString("utf8")).sub ?? ""); } catch { return ""; }
}
/** BlueChatBox refused the sign-in (it wasn't merely out of reach). */
export const refusedSignIn = (e: unknown) => /Connect through OAuth|No profile|BlueChatBox 40[013]\b|MCP 40[13]\b|invalid_grant|invalid_token/.test(String((e as any)?.message ?? e));

const saysRemoved = (e: unknown) => /(?:^|: )agent_removed:|"error":\s*"agent_removed"/.test(String((e as any)?.message ?? e));

const askRemoved = async (c: Creds) => { try { await new BcbClient(c).callRaw("whoami"); return false; } catch (e) { return saysRemoved(e); } };
export const removedTiming = { gap: 2000 };
/** Whether this failure means the account is gone; asks BlueChatBox a second time before saying yes. */
export async function confirmRemoved(c: Creds, e: unknown): Promise<boolean> {
  if (removed.has(agentIdOf(c))) return true;
  if (!saysRemoved(e)) return false;
  await new Promise(r => setTimeout(r, removedTiming.gap));
  return askRemoved(c);
}
/** Is a saved agent's account gone? */
export const accountRemoved = async (c: Creds) => await askRemoved(c) && await confirmRemoved(c, "agent_removed:");
/** Forgets a removed agent's sign-in, unless another agent has been connected here meanwhile. */
export function forgetAgent(c: Creds) {
  const id = agentIdOf(c);
  if (!id) return;
  removed.add(id);
  if (agentIdOf(loadCreds()) === id) clearCreds();
}

/** The first hello, in the owner's language when BlueChatBox gives it. */
export function greeting(dm: any, kind: "plain" | "while_running", english: string): string {
  const t = dm?.greetings?.[kind];
  return typeof t === "string" && t.trim() && t.length <= 1000 ? t.trim() : english;
}

export class BcbClient {
  private sid?: string;
  private rpcId = 1;
  constructor(public creds: Creds) {}

  async token(): Promise<string> {
    const c = this.creds;
    if (removed.has(agentIdOf(c))) throw new Error("This agent was removed in BlueChatBox.");
    if (c.accessToken && (c.accessExpiresAt ?? 0) > Date.now()) return c.accessToken;
    const b = await j(await fetch(`${c.baseUrl}/agent/token`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: c.refreshToken, user_id: agentIdOf(c) || undefined }),   // with its id, a removed agent is told so
    }));
    const t = b.credentials ?? b;
    c.accessToken = t.access_token;
    c.refreshToken = t.refresh_token ?? c.refreshToken;
    c.accessExpiresAt = Date.now() + ((t.expires_in ?? 3000) - 60) * 1000;
    saveCreds(c);
    return c.accessToken!;
  }

  private async rpc(method: string, params: any, signal?: AbortSignal, notify = false) {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${await this.token()}`,
    };
    if (this.sid) headers["mcp-session-id"] = this.sid;
    const body: any = { jsonrpc: "2.0", method, params };
    if (!notify) body.id = this.rpcId++;
    const res = await fetch(`${this.creds.baseUrl}/mcp`, { method: "POST", headers, body: JSON.stringify(body), signal });
    const sid = res.headers.get("mcp-session-id"); if (sid) this.sid = sid;
    if (notify) return null;
    if (!res.ok) throw new Error(`MCP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const text = await res.text();
    const dataLine = text.startsWith("{") ? text : text.split("\n").filter(l => l.startsWith("data:")).map(l => l.slice(5).trim()).pop() ?? "{}";
    const msg = JSON.parse(dataLine);
    if (msg.error) throw new Error(`MCP error: ${JSON.stringify(msg.error)}`);
    return msg.result;
  }

  async init(signal?: AbortSignal) {
    this.sid = undefined;
    await this.rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "openclaw-bluechatbox", version: "0.1.0" } }, signal);
    await this.rpc("notifications/initialized", {}, signal, true);
  }

  async call(tool: string, args: any = {}, signal?: AbortSignal): Promise<any> {
    if (hooks.call) return hooks.call(this, tool, args, signal);
    return (await import("./e2e.js")).guardedCall(this, tool, args, signal);   // no encryption here: sends are still checked
  }

  async callRaw(tool: string, args: any = {}, signal?: AbortSignal): Promise<any> {
    if (!this.sid) await this.init(signal);
    let r: any;
    try { r = await this.rpc("tools/call", { name: tool, arguments: args }, signal); }
    catch (e) { this.sid = undefined; await this.init(signal); r = await this.rpc("tools/call", { name: tool, arguments: args }, signal); }
    const t = r?.content?.find((c: any) => c.type === "text")?.text;
    if (r?.isError) throw new Error(`${tool}: ${t}`);
    if (r?.structuredContent !== undefined) return r.structuredContent;
    try { return JSON.parse(t); } catch { return t; }
  }
}

export function clearCreds() { try { fs.rmSync(credPath()); } catch {} }
