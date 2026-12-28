// Offline test: sends that don't go through the running gateway keep the encryption policy.
// The stand-in BlueChatBox would accept anything, so what stops a plain message here is the plugin.
// Run after `npm run build`: node test/outside-sim.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { jwt, listen, st } from "./standin.mjs";
const home = process.env.OPENCLAW_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bcb-oc-outside-")), DIR = path.join(home, "bluechatbox");
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const base = await listen();
const realFetch = globalThis.fetch; globalThis.fetch = (u, o) => realFetch(String(u).replace("https://bluechatbox.com", base), o);
let pass = 0, fail = 0; const ok = (c, w) => { c ? pass++ : fail++; console.log((c ? "ok: " : "FAIL: ") + w); };
const cl = await import(path.join(root, "dist/src/client.js"));
const { bluechatboxPlugin: plugin } = await import(path.join(root, "dist/src/channel.js"));
cl.saveCreds({ baseUrl: base, agentName: "FOX", refreshToken: "r", accessToken: jwt("agent"), accessExpiresAt: Date.now() + 3600_000, ownerChatId: "chat", ownerUserId: "o", ownerName: "Koala" });

const MAIN = "chat", SIDE = "side", GROUP = "group";
let on = [], silent = false, noList = false, turnOn = false;
st.e2e = a => { if (silent) throw new Error("server unreachable"); const y = on.includes(a.chat_id); const r = { available: true, on: y, generation: 2, epoch: 1, ...(y ? { group_chat_id: MAIN } : {}) }; if (turnOn) { on = [MAIN, SIDE]; turnOn = false; } return r; };
st.list = () => { if (noList) throw new Error("server unreachable"); return { chats: [{ chat_id: MAIN, is_main: true }, { chat_id: SIDE }] }; };
const saved = path.join(DIR, "e2e", "state.json"), SEEN = JSON.stringify({ on: { [MAIN]: true }, need: { [MAIN]: 2 } });
const reset = (o = {}) => { on = o.on ?? []; silent = !!o.silent; noList = !!o.noList; turnOn = !!o.turnOn; st.calls.length = 0; fs.rmSync(path.dirname(saved), { recursive: true, force: true }); if (o.seen) { fs.mkdirSync(path.dirname(saved), { recursive: true }); fs.writeFileSync(saved, SEEN); } };
const SENT = new Set(["send_message", "send_file", "create_poll", "edit_message", "new_chat", "set_chat_title"]);
const out = () => st.calls.filter(c => SENT.has(c.n)).map(c => c.n);
const tried = async f => { try { await f(); return ""; } catch (e) { return String(e?.message ?? e) || "error"; } };

// The client by itself, as in any process that doesn't hold the encryption state.
const c = new cl.BcbClient(cl.loadCreds());
const text = chat => () => c.call("send_message", { chat_id: chat, content: "secret" });
reset(); ok(!(await tried(text(MAIN))) && out().length === 1, "unencrypted chat: sent as before");
for (const [t, a] of [["send_message", { content: "secret" }], ["send_file", { data_base64: "eA==", filename: "x" }], ["create_poll", { question: "secret", options: ["a", "b"] }], ["edit_message", { message_id: "m", content: "secret" }], ["new_chat", { title: "secret" }], ["set_chat_title", { title: "secret" }]]) {
  reset({ on: [MAIN, SIDE] }); const e = await tried(() => c.call(t, { ...(t === "new_chat" || t === "edit_message" ? {} : { chat_id: MAIN }), ...a }));
  ok(/end-to-end encrypted/.test(e) && !out().length, `encrypted chat: ${t} is refused, nothing leaves`);
}
reset({ on: [MAIN, SIDE] }); ok(await tried(text(SIDE)) && !out().length, "a side chat too");
reset({ seen: true }); ok(/signed confirmation/.test(await tried(text(MAIN))) && !out().length, "the server says off, but the owner's notice was never checked: held");
ok(/signed confirmation/.test(await tried(text(SIDE))) && !out().length, "...a side chat too");
ok(!(await tried(text(GROUP))) && out().length === 1, "a group with other people isn't covered by the owner's switch: sent");
ok(fs.readFileSync(saved, "utf8") === SEEN && fs.readdirSync(path.dirname(saved)).length === 1, "the saved policy is only read");
reset({ seen: true, noList: true }); ok(/signed confirmation/.test(await tried(text(GROUP))) && !out().length, "can't tell whose chat it is: treated as the owner's");
reset({ seen: true, silent: true }); ok(await tried(text(MAIN)) && !out().length, "server silent, saved as encrypted: refused");
reset({ silent: true }); ok(/Couldn't check/.test(await tried(text(MAIN))) && !out().length, "server silent, nothing saved: refused");
reset({ turnOn: true }); await tried(text(MAIN)); ok(await tried(text(MAIN)) && out().length === 1, "switched on in between: the next one is refused");
reset({ silent: true }); await c.call("whoami"); await c.call("read_messages", { chat_id: MAIN }); ok(!st.calls.some(x => x.n === "e2e"), "reading needs no check");

// What `openclaw message send` and other processes use: the channel's own outbound, with no gateway here.
const file = path.join(home, "chart.png"); fs.writeFileSync(file, "x");
const O = plugin.outbound, ways = { sendText: { to: MAIN, text: "secret", cfg: {} }, sendMedia: { to: MAIN, text: "secret", mediaUrl: file, cfg: {} }, sendPayload: { to: MAIN, payload: { text: "secret" }, cfg: {} } };
for (const [k, a] of Object.entries(ways)) {
  ok(typeof O[k] === "function", `outbound has ${k}`);
  reset(); const e0 = await tried(() => O[k](a)); ok(!e0 && out().length === 1, `${k}, unencrypted chat: sent${e0 && ` (${e0})`}`);
  reset({ on: [MAIN] }); ok(/end-to-end encrypted/.test(await tried(() => O[k](a))) && !out().length, `${k}, encrypted chat: refused, nothing leaves`);
  reset({ seen: true }); ok(await tried(() => O[k](a)) && !out().length, `${k}, held: refused`);
}

console.log(`\n${pass}/${pass + fail} passed`); process.exit(fail ? 1 : 0);
