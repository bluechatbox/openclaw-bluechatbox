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
  return {
    baseUrl, agentName: name,
    refreshToken: t.refresh_token, accessToken: t.access_token,
    accessExpiresAt: Date.now() + ((t.expires_in ?? 3000) - 60) * 1000,
    claimCode: b.claim?.code, claimUri: b.claim?.claim_uri,
  };
}

export class BcbClient {
  private sid?: string;
  private rpcId = 1;
  constructor(public creds: Creds) {}

  async token(): Promise<string> {
    const c = this.creds;
    if (c.accessToken && (c.accessExpiresAt ?? 0) > Date.now()) return c.accessToken;
    const b = await j(await fetch(`${c.baseUrl}/agent/token`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: c.refreshToken }),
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
    return this.callRaw(tool, args, signal);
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
