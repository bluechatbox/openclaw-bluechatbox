// Offline test of src/e2e.ts against an in-memory stand-in for BlueChatBox's e2e server API.
// The owner's side is played by the MLS core directly, the way the web app does it.
// Run after `npm run build`: node test/e2e-sim.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bcb-e2e-sim-"));
process.env.OPENCLAW_STATE_DIR = dir;
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const { E2e } = await import(path.join(root, "dist/src/e2e.js"));
const { hooks } = await import(path.join(root, "dist/src/client.js"));
const { Device } = createRequire(import.meta.url)(path.join(root, "dist/mls/bcb_mls.js"));

const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = (u) => Buffer.from(u).toString("base64"), unb64 = (s) => new Uint8Array(Buffer.from(s, "base64"));
const MAIN = "main-chat", SIDE = "side-chat", OWNER = "owner", AGENT = "agent";
let ok = 0;
const check = (cond, what) => { if (!cond) { console.error("FAIL:", what); process.exit(1); } ok++; console.log("ok:", what); };

// ---- stand-in server ----
const srv = { on: false, devices: new Map(), commits: [], welcomes: [], rows: [], seq: 0, wid: 0 };
const devs = (u) => srv.devices.get(u) ?? srv.devices.set(u, new Map()).get(u);
function api(tool, a) {
  if (tool === "e2e") switch (a.action) {
    case "state": return { available: true, on: srv.on, group_chat_id: MAIN, epoch: srv.commits.length };
    case "devices": return { devices: [...devs(a.user_id)].map(([device_id, kps]) => ({ device_id, unused: kps.length })) };
    case "publish_key_packages": { const l = devs(AGENT).get(a.device_id) ?? []; l.push(...a.packages); devs(AGENT).set(a.device_id, l); return { unused: l.length }; }
    case "forget_device": for (const m of srv.devices.values()) m.delete(a.device_id); return {};
    case "claim_key_package": { const l = devs(a.user_id).get(a.device_id); if (!l?.length) throw new Error("none left"); return { key_package: l.shift() }; }
    case "epoch": return { epoch: srv.commits.length };
    case "commits_since": return { commits: srv.commits.map((commit, epoch) => ({ epoch, commit })).filter(c => c.epoch >= a.from_epoch) };
    case "submit_commit":
      if (a.epoch !== srv.commits.length) throw new Error(`mls_epoch_conflict (${srv.commits.length})`);
      srv.commits.push(a.commit);
      for (const w of a.welcomes ?? []) srv.welcomes.push({ id: ++srv.wid, device_id: w.device_id, group_chat_id: MAIN, epoch: a.epoch, welcome: w.welcome });
      return { epoch: srv.commits.length };
    case "welcomes": return { welcomes: srv.welcomes.filter(w => w.device_id === a.device_id) };
    case "ack_welcome": srv.welcomes = srv.welcomes.filter(w => w.id !== a.id); return {};
  }
  if (tool === "send_message") {
    if (srv.on && !a.e2e) throw new Error("This chat is end-to-end encrypted…");
    const row = { id: `m${++srv.seq}`, seq: srv.seq, chat_id: a.chat_id, user_id: AGENT, content: a.e2e ? "🔒 Encrypted message" : a.content, ...(a.e2e ? { e2e: { v: 2, ...a.e2e } } : {}) };
    srv.rows.push(row); return { message: { id: row.id } };
  }
  if (tool === "edit_message") { const r = srv.rows.find(x => x.id === a.message_id); r.e2e = { v: 2, ...a.e2e }; return { ok: true }; }
  if (tool === "wait_for_messages") return { messages: srv.rows.filter(r => r.seq > (a.after ?? 0)).map(r => structuredClone(r)) };
  throw new Error("unexpected tool " + tool);
}
const tok = "x." + Buffer.from(JSON.stringify({ sub: AGENT })).toString("base64url") + ".y";
const client = { token: async () => tok, callRaw: async (t, a) => structuredClone(api(t, structuredClone(a))) };
client.call = (t, a, s) => hooks.call ? hooks.call(client, t, a, s) : client.callRaw(t, a, s);
const creds = { baseUrl: "x", refreshToken: "x", agentName: "Test", ownerChatId: MAIN, ownerUserId: OWNER };

// ---- the owner's browser ----
const web = new Device(enc.encode(`${OWNER}/web1`));
devs(OWNER).set("web1", [b64(web.keyPackage())]);
const g = enc.encode(MAIN);
function ownerSync() {
  for (const [epoch, c] of srv.commits.entries()) if (epoch === Number(web.epoch(g))) web.process(g, unb64(c));
  const want = [...[OWNER, AGENT].flatMap(u => [...devs(u).keys()].map(d => `${u}/${d}`))];
  const have = new Set(web.members(g));
  const add = want.filter(x => !have.has(x)), gone = [...have].filter(x => !want.includes(x));
  if (!add.length && !gone.length) return;
  const kps = add.map(x => { const [u, d] = x.split("/"); return { u, d, kp: unb64(api("e2e", { action: "claim_key_package", user_id: u, device_id: d }).key_package) }; });
  const c = web.changeMembers(g, kps.map(k => k.kp), gone.map(x => enc.encode(x)));
  api("e2e", { action: "submit_commit", epoch: Number(web.epoch(g)), commit: b64(c.commit), welcomes: c.welcome ? kps.map(k => ({ user_id: k.u, device_id: k.d, welcome: b64(c.welcome) })) : [] });
  web.applyPendingCommit(g);
}
function ownerSend(chat, text) {
  ownerSync();
  const msg = b64(web.encrypt(g, enc.encode(JSON.stringify({ chat_id: chat, text, reply_to: null }))));
  srv.rows.push({ id: `m${++srv.seq}`, seq: srv.seq, chat_id: chat, user_id: OWNER, content: "🔒 Encrypted message", e2e: { v: 2, epoch: Number(web.epoch(g)), msg } });
  return srv.seq;
}
const ownerRead = (row) => JSON.parse(dec.decode(web.process(g, unb64(row.e2e.msg)).plaintext));

// 1. Start while off: registers key packages, doesn't encrypt.
let e = new E2e(client, creds);
await e.start(new AbortController().signal);
check(e.active, "active when the feature is available");
const agentDev = [...devs(AGENT).keys()][0];
check(devs(AGENT).get(agentDev).length >= 20, "published key packages");
await client.call("send_message", { chat_id: MAIN, content: "plain while off" });
check(srv.rows.at(-1).content === "plain while off", "plain send while off");

// 2. Owner turns it on, creates the group and adds the agent.
srv.on = true;
web.createGroup(g);
ownerSync();
check(web.members(g).length === 2, "owner added the agent device");
let after = ownerSend(MAIN, "hello agent");
let r = await client.call("wait_for_messages", { after: after - 1 });
check(r.messages[0].content === "hello agent", "agent decrypts after joining from the welcome");

// 3. Agent replies (send rejected as plain -> encrypted).
await client.call("send_message", { chat_id: MAIN, content: "hi owner", reply_to: r.messages[0].id });
let row = srv.rows.at(-1);
check(row.e2e && row.content === "🔒 Encrypted message", "agent's reply went out encrypted");
check(ownerRead(row).text === "hi owner" && ownerRead.length >= 0, "owner decrypts the agent's reply");
// Edit (streaming) of the agent's own message.
await client.call("edit_message", { message_id: row.id, content: "hi owner, edited", streaming: true });
check(ownerRead(srv.rows.at(-1)).text === "hi owner, edited", "owner decrypts the agent's edit");
// Reading back our own messages comes from the saved copy.
r = await client.call("wait_for_messages", { after: 0 });
check(r.messages.find(m => m.id === row.id).content === "hi owner, edited", "agent reads its own encrypted message back");
check(r.messages.find(m => m.content === "hello agent"), "already-decrypted message read again from the store");

// 4. Side chat shares the group.
after = ownerSend(SIDE, "in a side chat");
r = await client.call("wait_for_messages", { after: after - 1 });
check(r.messages[0].content === "in a side chat", "side chat message decrypts");

// 5. Restart: state restored from disk.
hooks.call = undefined;
e = new E2e(client, creds);
await e.start(new AbortController().signal);
after = ownerSend(MAIN, "after restart");
r = await client.call("wait_for_messages", { after: after - 1 });
check(r.messages[0].content === "after restart", "decrypts after a restart");
check(fs.statSync(path.join(dir, "bluechatbox/e2e/mls.bin")).mode % 0o1000 === 0o600, "state file is owner-only");

// 6. Owner adds a second device (new epoch); agent catches up.
const web2 = new Device(enc.encode(`${OWNER}/web2`));
devs(OWNER).set("web2", [b64(web2.keyPackage())]);
after = ownerSend(MAIN, "after a new device");
r = await client.call("wait_for_messages", { after: after - 1 });
check(r.messages[0].content === "after a new device", "decrypts after a commit it missed");

// 7. Lost state: new device, old one forgotten, owner re-adds.
hooks.call = undefined;
fs.rmSync(path.join(dir, "bluechatbox/e2e/mls.bin"));
e = new E2e(client, creds);
await e.start(new AbortController().signal);
check(!devs(AGENT).has(agentDev) && devs(AGENT).size === 1, "old device forgotten, new one registered");
after = ownerSend(MAIN, "after re-add");
r = await client.call("wait_for_messages", { after: after - 1 });
check(r.messages[0].content === "after re-add", "new install decrypts after the owner re-adds it");
r = await client.call("wait_for_messages", { after: 0 });
check(r.messages.find(m => m.id === "m3")?.content.startsWith("🔒"), "older messages show as unreadable on the new install");

console.log(`\nAll ${ok} checks passed.`);
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);
