// End-to-end encryption (MLS, RFC 9420) for the chats between the agent and its owner. The
// protocol every client follows is in BlueChatBox's agent e2e docs: one MLS group per owner↔agent
// pair, named by their main chat (side chats share it); members are every e2e device of the owner
// and this plugin install. The server never sees a key or a message: it hands out key packages,
// keeps commits in one order and passes welcomes.
//
// This module sits under BcbClient.call: once the owner's account has the feature, send_message and
// edit_message to an encrypted chat are encrypted here, and read_messages / wait_for_messages come
// back with the text decrypted, so the rest of the plugin works as before. The MLS core (mls-rs
// built to wasm, from bluechatbox/bluechatbox-mls) ships in ../mls.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { hooks, saveCreds, type BcbClient, type Creds } from "./client.js";

const req = createRequire(import.meta.url);
let core: any;
const mls = () => (core ??= req("../mls/bcb_mls.js"));

const stateDir = () => path.join(process.env.OPENCLAW_STATE_DIR ?? path.join(os.homedir(), ".openclaw"), "bluechatbox", "e2e");
const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
const gid = (main: string) => enc.encode(main);
// A message can be edited, so a decrypted copy is kept per message id *and* ciphertext.
const keyOf = (id: string, msg: string) => `${id}:${crypto.createHash("sha256").update(msg).digest("base64url").slice(0, 16)}`;
const PLACEHOLDER = "🔒 Encrypted message";
const MAX_PLAIN = 5000;

type ChatState = { available: boolean; on: boolean; group_chat_id?: string; epoch?: number };
type Saved = { user_id: string; device_id: string; joined: Record<string, number> };
type Plain = { chat_id: string; text: string | null; reply_to?: string | null; buttons?: unknown; failed?: "before_device" | "unreadable"; at: number };
type Log = { info?: (s: string) => void; warn?: (s: string) => void };

/** Written like the credentials: owner-only file, replaced in one step. */
function writeSecret(p: string, data: string | Uint8Array) {
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, p);
}

/** One process at a time owns the MLS state. The lock file holds our pid; a dead process's lock is taken over. */
function takeLock(): boolean {
  const p = path.join(stateDir(), "lock");
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(p, String(process.pid), { flag: "wx", mode: 0o600 });
      process.once("exit", () => { try { if (fs.readFileSync(p, "utf8") === String(process.pid)) fs.rmSync(p); } catch {} });
      return true;
    } catch {
      let pid = 0; try { pid = Number(fs.readFileSync(p, "utf8")) || 0; } catch {}
      if (pid === process.pid) return true;
      let alive = false; try { if (pid) { process.kill(pid, 0); alive = true; } } catch {}
      if (alive) return false;
      try { fs.rmSync(p); } catch {}
    }
  }
  return false;
}

function userIdFromToken(token: string): string {
  const part = token.split(".")[1] ?? "";
  const sub = JSON.parse(Buffer.from(part, "base64url").toString("utf8"))?.sub;
  if (!sub) throw new Error("no user id in the access token");
  return String(sub);
}

export class E2e {
  private st!: Saved;
  private device: any = null;
  private plain = new Map<string, Plain>();
  private plainDirty = false;
  private lostDevice?: string;
  private chain: Promise<unknown> = Promise.resolve();
  private states = new Map<string, { at: number; s: ChatState }>();
  private sentChat = new Map<string, string>();      // our encrypted messages: id -> chat (for edits)
  private synced = new Map<string, { commits: number; roster: number }>();
  private lastRegister = 0;
  active = false;

  constructor(private c: BcbClient, private creds: Creds, private log: Log = {}) {}

  /** Call once when the channel starts. Turns encryption handling on if the owner's account has
   *  the feature; registers this install as a device so the owner can switch encryption on. */
  async start(signal?: AbortSignal): Promise<void> {
    if (!this.creds.ownerChatId) return;
    let s: ChatState;
    try { s = await this.state(this.creds.ownerChatId, true); }
    catch (e: any) { this.log.warn?.(`bluechatbox e2e: ${e?.message ?? e}`); return; }   // older server
    if (!s.available) return;
    if (!takeLock()) { this.log.warn?.("bluechatbox e2e: another OpenClaw process holds the encryption state; this one won't encrypt"); return; }
    await this.run(async () => {
      await this.load();
      await this.register();
      if (s.on && s.group_chat_id) await this.sync(s.group_chat_id, true, true);
    });
    this.active = true;
    hooks.call = (client, tool, args, sig) => this.call(client, tool, args, sig);
    this.log.info?.(`bluechatbox: end-to-end encryption ready (${s.on ? "on" : "off"} for your chat)`);
    // Keep key packages topped up and the member list current while the gateway runs.
    (async () => {
      while (!signal?.aborted) {
        await new Promise(r => setTimeout(r, 10 * 60_000));
        if (signal?.aborted) break;
        try {
          const now = await this.state(this.creds.ownerChatId!, true);
          await this.run(async () => {
            await this.register();
            if (now.on && now.group_chat_id) await this.sync(now.group_chat_id, true, true);
          });
        } catch (e: any) { this.log.warn?.(`bluechatbox e2e: ${e?.message ?? e}`); }
      }
    })();
  }

  // ---- state ---------------------------------------------------------------------------------

  /** Serialises everything that touches the MLS state, and saves it after each step. */
  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(async () => {
      try { return await fn(); }
      finally { if (this.device) this.save(); }
    });
    this.chain = next.catch(() => {});
    return next;
  }

  private async load() {
    if (this.device) return;
    const userId = userIdFromToken(await this.c.token());
    const dir = stateDir();
    let st: Saved | null = null; try { st = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")); } catch {}
    let snap: Uint8Array | null = null; try { snap = new Uint8Array(fs.readFileSync(path.join(dir, "mls.bin"))); } catch {}
    const { Device } = mls();
    if (st && st.user_id === userId && snap) {
      this.st = st;
      this.device = Device.restore(snap);
    } else {
      // First start, or the state was lost: a new device. The old one (if we know it) is forgotten
      // on the server, and the owner's next online device adds this one in its place.
      const old = this.creds.e2eDevice;
      this.lostDevice = old && old !== st?.device_id ? old : st?.device_id;
      this.st = { user_id: userId, device_id: crypto.randomUUID(), joined: {} };
      this.device = new Device(enc.encode(`${userId}/${this.st.device_id}`));
      this.creds.e2eDevice = this.st.device_id;
      saveCreds(this.creds);
      try { fs.rmSync(path.join(dir, "plain.json")); } catch {}
    }
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(dir, "plain.json"), "utf8")) as Record<string, Plain>;
      for (const [k, v] of Object.entries(saved)) this.plain.set(k, v);
    } catch {}
  }

  private save() {
    const dir = stateDir();
    writeSecret(path.join(dir, "mls.bin"), this.device.export());
    writeSecret(path.join(dir, "state.json"), JSON.stringify(this.st));
    if (this.plainDirty) {
      const rows = [...this.plain.entries()].sort((a, b) => b[1].at - a[1].at).slice(0, MAX_PLAIN);
      this.plain = new Map(rows);
      writeSecret(path.join(dir, "plain.json"), JSON.stringify(Object.fromEntries(rows)));
      this.plainDirty = false;
    }
  }

  private keep(key: string, p: Plain) { this.plain.set(key, p); this.plainDirty = true; }

  private e2e(action: string, args: Record<string, unknown> = {}) {
    return this.c.callRaw("e2e", { action, ...args });
  }

  async state(chatId: string, fresh = false): Promise<ChatState> {
    const hit = this.states.get(chatId);
    if (hit && !fresh && Date.now() - hit.at < 30_000) return hit.s;
    const s = await this.e2e("state", { chat_id: chatId }) as ChatState;
    this.states.set(chatId, { at: Date.now(), s });
    return s;
  }

  /** This install keeps at least 5 unused key packages on the server (tops up to 20). */
  private async register() {
    if (this.lostDevice) {
      try { await this.e2e("forget_device", { device_id: this.lostDevice }); } catch {}
      this.lostDevice = undefined;
    }
    const r: any = await this.e2e("devices", { user_id: this.st.user_id });
    const unused = (r?.devices ?? []).find((x: any) => x.device_id === this.st.device_id)?.unused ?? 0;
    this.lastRegister = Date.now();
    if (unused >= 5) return;
    const packages = Array.from({ length: 20 - unused }, () => b64(this.device.keyPackage()));
    await this.e2e("publish_key_packages", {
      device_id: this.st.device_id, platform: "openclaw", label: `OpenClaw (${this.creds.agentName})`.slice(0, 80), packages,
      ...(unused === 0 ? { last_resort: b64(this.device.keyPackage()) } : {}),
    });
  }

  // ---- group ---------------------------------------------------------------------------------

  /** Brings the group up to date: joins from a waiting welcome, applies the commits we missed and
   *  (while encryption is on) adds the owner's and our devices that should be in and removes ones
   *  that are gone. Creates the group if nobody has yet. False if we're not in it yet. */
  private async sync(main: string, on: boolean, force = false): Promise<boolean> {
    const d = this.device, g = gid(main), now = Date.now();
    const last = this.synced.get(main) ?? { commits: 0, roster: 0 };
    if (!d.hasGroup(g)) {
      const r: any = await this.e2e("welcomes", { device_id: this.st.device_id });
      for (const w of (Array.isArray(r) ? r : r?.welcomes ?? [])) {
        if (w.group_chat_id !== main) continue;
        try { d.join(unb64(w.welcome)); this.st.joined[main] = w.epoch + 1; }
        catch { /* a welcome to an older version of the group */ }
        try { await this.e2e("ack_welcome", { id: w.id }); } catch {}
      }
    }
    if (!d.hasGroup(g)) {
      const r: any = await this.e2e("epoch", { chat_id: main });
      const epoch = Number(r?.epoch ?? r ?? 0);
      if (epoch > 0 || !on) return false;          // someone else made it: we wait to be added
      d.createGroup(g);
      this.st.joined[main] = 0;
    }
    // Commits we missed, in order (skipped if we looked a moment ago).
    if (force || now - last.commits > 3000) {
      await this.applyCommits(main);
      last.commits = now;
    }
    if (on && (force || now - last.roster > 60_000)) {
      await this.reconcile(main);
      last.roster = now;
    }
    this.synced.set(main, last);
    return true;
  }

  private async applyCommits(main: string) {
    const d = this.device, g = gid(main);
    for (;;) {
      const r: any = await this.e2e("commits_since", { chat_id: main, from_epoch: Number(d.epoch(g)) });
      const commits: { epoch: number; commit: string }[] = Array.isArray(r) ? r : r?.commits ?? [];
      if (!commits.length) return;
      for (const c of commits) if (c.epoch === Number(d.epoch(g))) d.process(g, unb64(c.commit));
      if (commits.length < 500) return;
    }
  }

  private async reconcile(main: string) {
    const d = this.device, g = gid(main);
    const owner = this.creds.ownerUserId;
    if (!owner) return;
    const want: { user: string; device: string }[] = [];
    for (const u of [owner, this.st.user_id]) {
      const r: any = await this.e2e("devices", { user_id: u });
      for (const x of r?.devices ?? []) want.push({ user: u, device: x.device_id });
    }
    const idOf = (m: { user: string; device: string }) => `${m.user}/${m.device}`;
    const me = `${this.st.user_id}/${this.st.device_id}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      const have = new Set<string>(d.members(g));
      const wantIds = new Set(want.map(idOf));
      const missing = want.filter(m => !have.has(idOf(m)));
      const gone = [...have].filter(id => !wantIds.has(id) && id !== me);
      if (!missing.length && !gone.length) return;
      const adds: { m: { user: string; device: string }; kp: Uint8Array }[] = [];
      for (const m of missing) {
        try {
          const r: any = await this.e2e("claim_key_package", { user_id: m.user, device_id: m.device });
          adds.push({ m, kp: unb64(String(r?.key_package ?? r)) });
        } catch { /* that device has no key package left: it's added once it publishes more */ }
      }
      if (!adds.length && !gone.length) return;
      const epoch = Number(d.epoch(g));
      const c = d.changeMembers(g, adds.map(a => a.kp), gone.map(id => enc.encode(id)));
      const welcome = c.welcome ? b64(c.welcome) : null;
      try {
        await this.e2e("submit_commit", {
          chat_id: main, device_id: this.st.device_id, epoch, commit: b64(c.commit),
          ...(welcome ? { welcomes: adds.map(a => ({ user_id: a.m.user, device_id: a.m.device, welcome })) } : {}),
        });
        d.applyPendingCommit(g);
        if (adds.length || gone.length) this.log.info?.(`bluechatbox e2e: ${adds.length} device(s) added, ${gone.length} removed`);
        return;
      } catch (e: any) {
        d.clearPendingCommit(g);
        if (!String(e?.message ?? e).includes("mls_epoch_conflict")) throw e;
        await this.applyCommits(main);      // someone else committed first: take theirs, try again
      }
    }
  }

  // ---- messages ------------------------------------------------------------------------------

  private async encrypt(chatId: string, body: Record<string, unknown>): Promise<{ epoch: number; msg: string }> {
    const s = await this.state(chatId);
    if (!s.on || !s.group_chat_id) throw new Error("This chat isn't encrypted");
    const main = s.group_chat_id;
    return this.run(async () => {
      await this.load();
      if (!(await this.sync(main, true))) throw new Error("This agent hasn't been added to the encrypted chat yet: open the chat in BlueChatBox so your app can add it, then try again.");
      const g = gid(main);
      const epoch = Number(this.device.epoch(g));
      const msg = b64(this.device.encrypt(g, enc.encode(JSON.stringify({ chat_id: chatId, ...body }))));
      return { epoch, msg };
    });
  }

  /** Every message object in a tool result that carries e2e gets its text back. */
  private async decryptResult(r: any, chatHint?: string) {
    const items: { o: any; chat: string }[] = [];
    const walk = (x: any, chat?: string) => {
      if (Array.isArray(x)) { for (const y of x) walk(y, chat); return; }
      if (!x || typeof x !== "object") return;
      const here = typeof x.chat_id === "string" ? x.chat_id : chat;
      if ((x.id || x.message_id) && typeof x.e2e?.msg === "string") { if (here) items.push({ o: x, chat: here }); return; }
      for (const k of Object.keys(x)) walk(x[k], here);
    };
    walk(r, chatHint);
    if (!items.length) return;
    const need: typeof items = [];
    for (const it of items) {
      const p = this.plain.get(keyOf(String(it.o.id ?? it.o.message_id), it.o.e2e.msg));
      if (p) this.show(it.o, p); else need.push(it);
    }
    if (!need.length) return;
    need.sort((a, b) => (a.o.seq ?? 0) - (b.o.seq ?? 0));
    const byMain = new Map<string, typeof items>();
    for (const it of need) {
      const s = await this.state(it.chat).catch(() => null);
      if (!s?.group_chat_id) { this.show(it.o, { chat_id: it.chat, text: null, failed: "unreadable", at: Date.now() }); continue; }
      byMain.set(s.group_chat_id, [...(byMain.get(s.group_chat_id) ?? []), it]);
    }
    await this.run(async () => {
      await this.load();
      for (const [main, list] of byMain) {
        const inGroup = await this.sync(main, false).catch(() => false);
        const g = gid(main);
        for (const { o, chat } of list) {
          const id = String(o.id ?? o.message_id), key = keyOf(id, o.e2e.msg);
          const known = this.plain.get(key);      // decrypted while we waited for the lock
          if (known) { this.show(o, known); continue; }
          let p: Plain;
          try {
            if (!inGroup) throw new Error("not in group");
            if (Number(o.e2e.epoch) > Number(this.device.epoch(g))) await this.sync(main, false, true);
            const got = this.device.process(g, unb64(o.e2e.msg));
            if (got.kind !== "app" || !got.plaintext) throw new Error(got.kind);
            const body = JSON.parse(dec.decode(got.plaintext));
            // The server can't move a message between chats unnoticed.
            if (body.chat_id && body.chat_id !== chat) throw new Error("wrong chat");
            p = { chat_id: chat, text: String(body.text ?? ""), reply_to: body.reply_to ?? null, ...(body.buttons ? { buttons: body.buttons } : {}), at: Date.now() };
          } catch {
            const joined = this.st.joined[main];
            p = { chat_id: chat, text: null, at: Date.now(), failed: joined === undefined || Number(o.e2e.epoch) < joined ? "before_device" : "unreadable" };
          }
          this.keep(key, p);
          this.show(o, p);
        }
      }
    });
  }

  private show(o: any, p: Plain) {
    o.content = p.text ?? (p.failed === "before_device" ? "🔒 Sent before this agent was added to the encrypted chat" : PLACEHOLDER);
    if (p.reply_to && !o.reply_to) o.reply_to = p.reply_to;
    if (p.buttons && !o.buttons) o.buttons = p.buttons;
    o.e2e_plain = p.text !== null;
  }

  private async sendEncrypted(c: BcbClient, args: any, signal?: AbortSignal) {
    const body: Record<string, unknown> = { text: String(args.content ?? ""), reply_to: args.reply_to ?? null };
    if (args.buttons?.length) body.buttons = args.buttons;
    if (args.task) body.task = args.task;
    const e = await this.encrypt(args.chat_id, body);
    const out: any = { chat_id: args.chat_id, e2e: { ...e, ...(args.buttons?.length ? { buttons_meta: { count: args.buttons.length } } : {}) } };
    for (const k of ["reply_to", "agent_name", "streaming"]) if (args[k] !== undefined) out[k] = args[k];
    const r = await c.callRaw("send_message", out, signal);
    const id = r?.message?.id ?? r?.message_id ?? r?.id;
    if (id) {
      this.sentChat.set(String(id), args.chat_id);
      await this.run(async () => { this.keep(keyOf(String(id), e.msg), { chat_id: args.chat_id, text: String(args.content ?? ""), reply_to: args.reply_to ?? null, at: Date.now() }); });
    }
    return r;
  }

  private async editEncrypted(c: BcbClient, chatId: string, args: any, signal?: AbortSignal) {
    const body: Record<string, unknown> = { text: String(args.content ?? "") };
    if (args.task) body.task = args.task;
    const e = await this.encrypt(chatId, body);
    const out: any = { message_id: args.message_id, e2e: e };
    for (const k of ["streaming", "streaming_done"]) if (args[k] !== undefined) out[k] = args[k];
    const r = await c.callRaw("edit_message", out, signal);
    await this.run(async () => { this.keep(keyOf(String(args.message_id), e.msg), { chat_id: chatId, text: String(args.content ?? ""), at: Date.now() }); });
    return r;
  }

  private static refused(e: any) { return /end-to-end encrypted/i.test(String(e?.message ?? e)); }

  /** Every MCP tool call goes through here while encryption handling is active. */
  async call(c: BcbClient, tool: string, args: any, signal?: AbortSignal): Promise<any> {
    if (!this.active) return c.callRaw(tool, args, signal);
    if (tool === "send_message" && args?.chat_id && !args.e2e) {
      const s = await this.state(args.chat_id).catch(() => null);
      if (s?.on) return this.sendEncrypted(c, args, signal);
      try { return await c.callRaw(tool, args, signal); }
      catch (e) {
        if (!E2e.refused(e)) throw e;               // switched on in the last 30 s
        this.states.delete(args.chat_id);
        return this.sendEncrypted(c, args, signal);
      }
    }
    if (tool === "edit_message" && args?.message_id && !args.e2e) {
      const chat = this.sentChat.get(String(args.message_id));
      const s = chat ? await this.state(chat).catch(() => null) : null;
      if (chat && s?.on) return this.editEncrypted(c, chat, args, signal);
      return c.callRaw(tool, args, signal);
    }
    if (tool === "read_messages" || tool === "wait_for_messages") {
      const r = await c.callRaw(tool, args, signal);
      try { await this.decryptResult(r, args?.chat_id); }
      catch (e: any) { this.log.warn?.(`bluechatbox e2e: couldn't decrypt: ${e?.message ?? e}`); }
      return r;
    }
    return c.callRaw(tool, args, signal);
  }
}
