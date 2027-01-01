// Offline test: the owner removes the agent in BlueChatBox while the gateway runs (or BlueChatBox only hiccups).
// Run after `npm run build`: node test/removed-sim.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { execFileSync } from "node:child_process";
import { EARLY, firstLook, jwt, listen, st } from "./standin.mjs";
const dir = process.env.OPENCLAW_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bcb-oc-removed-"));
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const base = await listen();
const realFetch = globalThis.fetch; globalThis.fetch = (u, o) => realFetch(String(u).replace("https://bluechatbox.com", base), o);
// A stand-in `openclaw` command: keeps commands.ownerAllowFrom in a file.
const bin = path.join(dir, "bin"), owners = path.join(dir, "owners"); fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, "openclaw"), `#!/bin/sh\nif [ "$2" = get ]; then cat "${owners}" 2>/dev/null; fi\nif [ "$2" = set ] && [ "$3" = commands.ownerAllowFrom ]; then printf '%s' "$4" > "${owners}"; fi\n`, { mode: 0o755 });
process.env.PATH = bin + ":" + process.env.PATH;
const cl = await import(path.join(root, "dist/src/client.js"));
cl.removedTiming.gap = 50;
const { bluechatboxPlugin } = await import(path.join(root, "dist/src/channel.js"));
const { connect, status, waits } = await import(path.join(root, "dist/src/connect.js"));
Object.assign(waits, { step: 20, first: 60, more: 60, reload: 60, restart: 60 });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0; const ok = (c, w) => { c ? pass++ : fail++; console.log((c ? "ok: " : "FAIL: ") + w); };
const file = path.join(dir, "bluechatbox", "credentials.json"), have = () => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8"));
const put = (sub = "old-agent", o = {}) => cl.saveCreds({ baseUrl: base, agentName: "FOX", refreshToken: "r", accessToken: jwt(sub), accessExpiresAt: Date.now() + 3600_000, ownerChatId: "chat", ownerUserId: "o", ownerName: "Koala", cursors: { chat: 1 }, ...o });
const lines = [], log = { info() {}, warn: t => lines.push("W " + t), error: t => lines.push("E " + t), debug() {} };
const run = () => { const stop = new AbortController(); let ended = false, shown; const done = bluechatboxPlugin.gateway.startAccount({ abortSignal: stop.signal, cfg: {}, log, accountId: "default", getStatus: () => ({}), setStatus: s => { shown = s; } }).then(() => { ended = true; }); return { stop, done, get ended() { return ended; }, get shown() { return shown; } }; };

put(); let g = run(); await sleep(1200); st.mode = "refused"; st.status = "old"; await sleep(2500);
ok(!!have() && lines.some(l => /^W .*poll error/.test(l)), "refused, and BlueChatBox can't say more: it keeps trying and keeps the sign-in");
st.status = "once"; await sleep(1500); st.status = "once"; await sleep(6000); ok(!!have(), "one \"removed\" that isn't confirmed: the sign-in stays");
st.mode = "down"; st.status = "removed"; await sleep(5000); ok(!!have(), "BlueChatBox is down: the sign-in stays");
g.stop.abort(); await g.done; st.mode = "ok"; await sleep(100); lines.length = 0;
g = run(); await sleep(1200); ok(!lines.some(l => /poll error/.test(l)), "back: connected with the same sign-in");
st.mode = "refused"; st.status = "removed"; await sleep(2500);
ok(!have() && lines.some(l => /^E .*"FOX" was removed in BlueChatBox\. To connect again, run: openclaw bluechatbox connect/.test(l)), "really removed: the sign-in is forgotten and the log says what to do");
ok(g.shown?.running === false && /was removed/.test(g.shown?.lastError ?? ""), "...and so does the channel's status");
const n0 = st.calls.length, t0 = st.tokens; await sleep(2500); ok(st.calls.length === n0 && st.tokens === t0, "...it stops asking BlueChatBox");
ok(!g.ended, "...and the gateway isn't made to restart it over and over"); g.stop.abort(); await g.done; ok(g.ended, "...until the gateway itself stops");

const say = []; console.log = (o => t => { if (/^(ok|FAIL):|passed/.test(t)) o(t); else say.push(String(t)); })(console.log.bind(console));
fs.writeFileSync(owners, '["bluechatbox:chat"]'); put("second"); st.mode = "refused"; st.status = "removed"; st.greetings = { plain: "你好！" };
await status(); ok(say.some(l => /this agent was removed/.test(l)) && !!have(), "status says it was removed (and changes nothing)");
await connect("Fox 2", { yes: true, owner: "koala" });
ok(have()?.ownerChatId === "new-chat" && say.some(l => /was removed in BlueChatBox\. Connecting a new agent/.test(l)), "connect starts fresh without a disconnect first");
ok(have()?.hello === "你好！" && !st.calls.some(c => c.n === "send_message"), "the first hello is in the owner's language, and waits for the gateway");
ok(say.some(l => /One step left: start OpenClaw/.test(l)) && !say.some(l => /just said hello/.test(l)), "no gateway answers: connect says the one step that's left");
ok(fs.readFileSync(owners, "utf8") === '["bluechatbox:chat","bluechatbox:new-chat"]', "the new chat is listed as the owner's");
fs.writeFileSync(owners, '["telegram:1"]'); fs.rmSync(file); st.greetings = undefined; await connect("Fox 3", { yes: true, owner: "koala" });
ok(fs.readFileSync(owners, "utf8") === '["telegram:1"]', "an owner list made for another app is left alone");
ok(/^Hi! I'm your OpenClaw agent/.test(have()?.hello), "without a greeting from BlueChatBox: the English one");
const hellos = () => st.calls.filter(c => c.n === "send_message" && /^Hi! I'm your/.test(c.a.content)).length;
st.early = EARLY; st.calls.length = 0; waits.first = 6000; say.length = 0; fs.rmSync(file);
let c4 = connect("Fox 4", { yes: true, owner: "koala" }); while (!have()?.hello) await sleep(10); g = run(); await c4; await sleep(1500); g.stop.abort(); await g.done;
ok(hellos() === 1 && !have().hello && say.some(l => /Fox 4" just said hello in BlueChatBox and is ready/.test(l)), "a running gateway: it says hello once, and only then connect says ready");
ok(firstLook()?.["new-chat"] === 0, "what the owner wrote before the first start is read, not skipped");
g = run(); await sleep(1000); g.stop.abort(); await g.done; ok(hellos() === 1, "...and not again after a restart");
say.length = 0; await connect("Fox 4", { yes: true }); ok(hellos() === 1 && !have().hello && say.some(l => /already connected/.test(l)), "connect again: nothing new, no second hello");
console.log(`\n${pass}/${pass + fail} passed`); process.exit(fail ? 1 : 0);
