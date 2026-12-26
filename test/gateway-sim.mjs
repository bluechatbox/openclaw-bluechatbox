// The plugin inside a real OpenClaw gateway, with a stand-in BlueChatBox server and a scripted model.
// Its own throwaway state folder and port: it never touches ~/.openclaw or bluechatbox.com.
// Run after `npm run build`: node test/gateway-sim.mjs   (needs `openclaw` on the PATH; VERBOSE=1 shows the gateway's log)
import http from "node:http"; import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { spawn, execFileSync } from "node:child_process"; import crypto from "node:crypto";
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const state = fs.mkdtempSync(path.join(os.tmpdir(), "bcb-gateway-sim-"));
const MAIN = "11111111-1111-4111-8111-111111111111", GROUP = "22222222-2222-4222-8222-222222222222", OWNER = "33333333-3333-4333-8333-333333333333", AGENT = "44444444-4444-4444-8444-444444444444", FRIEND = "55555555-5555-4555-8555-555555555555";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const t0 = Date.now(), at = () => ((Date.now() - t0) / 1000).toFixed(1) + "s";
const deleted = [], reported = [], files = [];
const log = [];   // everything the agent posted: { at, chat, text, buttons, id }
let seq = 0; const msgs = []; const wake = new Set();
const json = (res, o, code = 200) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
const body = req => new Promise(r => { let s = ""; req.on("data", d => s += d); req.on("end", () => { try { r(JSON.parse(s)); } catch { r({}); } }); });

/* ---------------------------------------------------------------- BlueChatBox */
export function say(text, { chat = MAIN, from = OWNER, name = "Alex", button } = {}) {
  const m = { id: crypto.randomUUID(), chat_id: chat, seq: ++seq, content: text, sender: { user_id: from, name, username: name.toLowerCase() }, is_ai: false, ...(chat === GROUP ? { chat_kind: "group", is_group: true, mentions_me: true, from_owner: from === OWNER } : {}), ...(button ? { answered_button: button } : {}) };
  msgs.push(m); for (const w of wake) w(); return m;
}
const tools = {
  whoami: () => ({ user_id: AGENT, username: "a_claw", name: "Claw", claimed: true, owner: { user_id: OWNER, name: "Alex" }, features: { long_tasks: true, side_chats: false, command_list: true } }),
  report_commands: a => { reported.push(a.commands); return { commands: a.commands.length }; },
  set_capabilities: () => ({}), set_typing: () => ({}), mark_read: () => ({}), react_to_message: () => ({}),
  e2e: a => a.action === "state" ? { available: false } : {},
  list_owner_chats: () => ({ chats: [{ chat_id: MAIN, is_main: true, title: "" }] }),
  read_messages: a => ({ messages: msgs.filter(m => m.chat_id === a.chat_id).slice(-(a.limit ?? 50)) }),
  ask_owner: () => ({ decision: "allowed" }),
  delete_message: a => { deleted.push(a.message_id); return { deleted: true }; },
  send_file: a => { const id = crypto.randomUUID(); ++seq; files.push({ at: at(), chat: a.chat_id, name: a.filename, mime: a.mime_type, caption: a.caption ?? "", bytes: a.data_base64?.length ?? 0 }); return { message: { id, seq } }; },
  send_message: a => { const m = { id: crypto.randomUUID(), chat_id: a.chat_id, seq: ++seq, content: a.content, is_ai: true, is_mine: true, sender: { user_id: AGENT, name: "Claw", is_agent: true } }; msgs.push(m); log.push({ at: at(), chat: a.chat_id, id: m.id, text: a.content, buttons: a.buttons, task: a.task }); return { message: { id: m.id, seq: m.seq } }; },
  edit_message: a => { const m = msgs.find(x => x.id === a.message_id); if (m) m.content = a.content; const l = log.find(x => x.id === a.message_id); if (l) { l.text = a.content; if (a.task) l.task = a.task; } return { edited: true }; },
  wait_for_messages: async a => {
    const after = a.after_seq_by_chat ?? {}; const find = () => msgs.filter(m => !m.is_mine && m.seq > (after[m.chat_id] ?? 0));
    if (!Object.keys(after).length && !find().length) return { messages: msgs.slice(-1) };
    const end = Date.now() + (a.timeout_seconds ?? 25) * 1000;
    while (!find().length && Date.now() < end) await new Promise(r => { const f = () => { wake.delete(f); r(); }; wake.add(f); setTimeout(f, Math.min(1000, end - Date.now())); });
    return { messages: find() };
  },
};
const bcb = http.createServer(async (req, res) => {
  if (req.url === "/agent/token") return json(res, { access_token: "a", refresh_token: "r", expires_in: 3600 });
  const b = await body(req);
  if (b.method === "initialize") { res.setHeader("mcp-session-id", "s1"); return json(res, { jsonrpc: "2.0", id: b.id, result: {} }); }
  if (b.id === undefined) { res.writeHead(202); return res.end(); }
  const f = tools[b.params?.name];
  try { json(res, { jsonrpc: "2.0", id: b.id, result: f ? { structuredContent: await f(b.params.arguments ?? {}) } : { isError: true, content: [{ type: "text", text: `unknown tool ${b.params?.name}` }] } }); } catch (e) { json(res, { jsonrpc: "2.0", id: b.id, error: { message: String(e) } }); }
});

/* ---------------------------------------------------------------- the scripted model */
export const calls = [];
const textOf = m => typeof m?.content === "string" ? m.content : (m?.content ?? []).map(p => p.text ?? "").join("\n");
let script = () => ({ text: "ok" });
export const setScript = f => { script = f; };
const model = http.createServer(async (req, res) => {
  if (req.method === "GET") return json(res, { data: [{ id: "m1", object: "model" }] });
  const b = await body(req); const ms = b.messages ?? []; calls.push({ at: at(), model: b.model, messages: ms, tools: (b.tools ?? []).map(t => t.function?.name) });
  const out = await script(ms, b); const id = "c" + calls.length;
  const delta = out.tool ? { role: "assistant", tool_calls: [{ index: 0, id: "call_" + id, type: "function", function: { name: out.tool, arguments: JSON.stringify(out.args) } }] } : { role: "assistant", content: out.text };
  const fin = out.tool ? "tool_calls" : "stop", usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  if (!b.stream) return json(res, { id, object: "chat.completion", model: "m1", choices: [{ index: 0, message: { ...delta, tool_calls: delta.tool_calls?.map(({ index, ...x }) => x) }, finish_reason: fin }], usage });
  res.writeHead(200, { "content-type": "text/event-stream" });
  const w = o => res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: "m1", ...o })}\n\n`);
  w({ choices: [{ index: 0, delta, finish_reason: null }] }); w({ choices: [{ index: 0, delta: {}, finish_reason: fin }], usage }); res.write("data: [DONE]\n\n"); res.end();
});
const listen = s => new Promise(r => s.listen(0, "127.0.0.1", () => r(s.address().port)));

/* ---------------------------------------------------------------- the gateway */
const speech = { auto: "off", provider: "tts-local-cli", providers: { "tts-local-cli": { command: "ffmpeg", args: ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=duration=7", "{{OutputPath}}"], outputFormat: "mp3", timeoutMs: 20000 } } };
let gw;
export async function start(extra = {}) {
  const pb = await listen(bcb), pm = await listen(model); const port = 21000 + Math.floor(Math.random() * 8000);
  fs.mkdirSync(path.join(state, "bluechatbox"), { recursive: true }); fs.mkdirSync(path.join(state, "workspace"));
  fs.writeFileSync(path.join(state, "bluechatbox", "credentials.json"), JSON.stringify({ baseUrl: `http://127.0.0.1:${pb}`, refreshToken: "r", accessToken: "a", accessExpiresAt: Date.now() + 3600e3, agentName: "Claw", ownerChatId: MAIN, ownerUserId: OWNER, ownerName: "Alex", cursors: { [MAIN]: 0 } }));
  const cfg = {
    plugins: { load: { paths: [process.env.PLUGIN_DIR ?? root] }, entries: { bluechatbox: { enabled: true }, bonjour: { enabled: false } } }, channels: { bluechatbox: { enabled: true } },
    models: { providers: { sim: { baseUrl: `http://127.0.0.1:${pm}/v1`, apiKey: "sim", api: "openai-completions", models: [{ id: "m1", name: "Model One", contextWindow: 200000, maxTokens: 8000, input: ["text"], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }, ...["Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"].map((n, i) => ({ ...{ id: "m1", name: "Model One", contextWindow: 200000, maxTokens: 8000, input: ["text"], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }, id: `m${i + 2}`, name: `Model ${n}` }))] } } },
    agents: { defaults: { model: { primary: "sim/m1" }, workspace: path.join(state, "workspace") } },
    tools: { toolSearch: false, exec: { host: "gateway", security: "allowlist", ask: "always" } },
    gateway: { mode: "local", port, bind: "loopback", auth: { mode: "token", token: "sim" } },
    tts: speech,
    commands: { ownerAllowFrom: [`bluechatbox:${MAIN}`] }, ...extra,
  };
  fs.writeFileSync(path.join(state, "openclaw.json"), JSON.stringify(cfg, null, 1));
  const env = { ...process.env, OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"), BCB_DEBUG: process.env.VERBOSE ?? "", OPENCLAW_SKIP_BROWSER: "1", ...(process.env.LOG ? { OPENCLAW_LOG_LEVEL: process.env.LOG } : {}) };
  let out = ""; const add = d => { out += d; if (process.env.VERBOSE) process.stdout.write(d); };
  fs.writeFileSync("/tmp/bcb-gateway-sim.log", ""); setInterval(() => fs.writeFileSync("/tmp/bcb-gateway-sim.log", out), 1000).unref();
  run = async () => {
    toolSeen = false;
    gw = spawn("openclaw", ["gateway", "run", "--port", String(port)], { env, stdio: ["ignore", "pipe", "pipe"], cwd: path.join(state, "workspace"), detached: true });
    gw.stdout.on("data", add); gw.stderr.on("data", add);
    const end = Date.now() + 60000; while (Date.now() < end && !toolSeen) await sleep(200);
    if (!toolSeen) { console.error(out.slice(-3000)); process.exitCode = 1; stop(); await sleep(5000); }
  };
  await run();
}
let run;
const killAll = sig => { try { process.kill(-gw.pid, sig); } catch {} };
/** The computer loses power: no goodbye. Then it starts again with the same state. */
async function crash() { killAll("SIGKILL"); await sleep(1500); await run(); }
let toolSeen = false; const w0 = tools.wait_for_messages; tools.wait_for_messages = a => { if ((a.timeout_seconds ?? 0) > 5) toolSeen = true; return w0(a); };
export function stop() { killAll("SIGTERM"); bcb.close(); model.close(); bcb.closeAllConnections?.(); model.closeAllConnections?.(); setTimeout(() => { killAll("SIGKILL"); fs.rmSync(state, { recursive: true, force: true }); process.exit(process.exitCode ?? 0); }, 2500); }
export async function until(f, ms = 20000) { const end = Date.now() + ms; while (Date.now() < end) { const r = f(); if (r) return r; await sleep(100); } return undefined; }
export { log, msgs, MAIN, GROUP, OWNER, FRIEND, sleep, at, textOf };

/* ---------------------------------------------------------------- the checks */
let n = 0, bad = 0; const check = (c, what) => { n++; if (!c) bad++; console.log(`${c ? "ok" : "FAIL"} (${at()}): ${what}`); };
// What people wrote since the agent last spoke (OpenClaw adds context of its own as user messages).
const lastUser = ms => { let i = ms.length - 1; while (i >= 0 && ms[i].role !== "assistant") i--; return ms.slice(i + 1).filter(m => m.role === "user").map(textOf).join("\n"); };
process.on("uncaughtException", e => { console.error(e); process.exitCode = 1; stop(); });
await start(process.env.ONLY === "groupvoice" ? { tts: { ...speech, auto: "always" } } : {});
console.log(`gateway up (${at()})`);
setScript(async ms => {
  const last = ms[ms.length - 1], u = lastUser(ms);
  if (last.role !== "tool" && /plan dinner/.test(u)) return { tool: "ask_user", args: { questions: [{ id: "cuisine", header: "Dinner", question: "Which food do you feel like tonight?", options: [{ label: "Italian (Recommended)", description: "The place on Main Street" }, { label: "Thai" }] }] } };
  if (last.role !== "tool" && /plan a trip/.test(u)) return { tool: "ask_user", args: { questions: [{ id: "where", header: "Where", question: "Where to?", options: [{ label: "Sea" }, { label: "Mountains" }] }, { id: "when", header: "When", question: "When?", options: [{ label: "June" }, { label: "July" }] }] } };
  if (/Tuesday/.test(u) && ms.some(m => m.role === "tool" && /slow-done/.test(textOf(m)))) return { text: "NOTED Tuesday, after the slow job" };
  if (last.role === "tool") return { text: `RESULT ${textOf(last).slice(0, 200)}` };
  if (last.role !== "tool" && ms.slice(-5).some(m => m.role === "tool" && /may have had side effects/.test(textOf(m)))) return { text: "RESUMED the slow job" };
  if (/think it over/.test(u)) { await sleep(4000); return { text: "THOUGHT about it" }; }
  if (last.role !== "tool" && /your voice tool/.test(u)) return { tool: "tts", args: { text: "Here is what I found out for you." } };
  if (last.role !== "tool" && /post the clip/.test(u)) return { tool: "message", args: { action: "send", message: "", media: path.join(state, "workspace", "clip.mp3"), ...(/as voice/.test(u) ? { asVoice: true } : {}) } };
  if (/longer story/.test(u)) return { text: "STORY: once upon a time there was a small boat, and it sailed to the other side of the lake." };
  if (/from a friend/.test(u)) return { text: "FRIEND answered" };
  if (/slow job/.test(u)) return { tool: "exec", args: { command: "sleep 6; echo slow-done" } };
  if (/run the command/.test(u)) return { tool: "exec", args: { command: "echo hello-from-bcb" } };
  return { text: `ECHO ${(u.match(/hello there|Tuesday|second thing/) ?? ["?"])[0]}` };
});
const only = process.env.ONLY;   // ONLY=queue: just that part, a few times
const from = () => log.length;                                      // where to look from
const said = (re, n) => log.slice(n).find(l => re.test(l.text));
const ask = async () => { const n = from(); say("please run the command"); return until(() => log.slice(n).find(l => l.buttons?.some(b => b.label === "Allow once"))); };
const reply = (card, d) => card?.buttons?.find(b => b.label === { "allow-once": "Allow once", deny: "Don't allow" }[d])?.reply;
// Spoken replies (needs ffmpeg): voice notes, not music files.
const voices = async () => {
  const isNote = f => f?.name === "Voice note 0:07.m4a" && f.mime === "audio/mp4" && f.bytes > 1000;
  let f = files.length; say("/tts audio Hello from OpenClaw");
  check(isNote(await until(() => files[f], 15000)), "/tts audio arrives as a voice note with its length");
  f = files.length; let k = from(); say("/tts chat on"); await until(() => log.length > k, 10000); await sleep(500);
  f = files.length; k = from(); say("tell me a longer story");
  check(isNote(await until(() => files[f], 15000)), "with speech switched on, a reply is spoken too");
  await sleep(1500);
  const shownAs = log.slice(k).filter(l => /STORY/.test(l.text)).length + files.slice(f).filter(x => /STORY/.test(x.caption)).length;
  check(shownAs === 1 && files.length === f + 1, "...and its words show once");
  if (process.env.CALLS) console.log(JSON.stringify(log.slice(k)), JSON.stringify(files.slice(f)));
  say("/tts chat off"); await sleep(2500);
  f = files.length; say("say it with your voice tool");
  check(isNote(await until(() => files[f], 15000)), "the agent's own speech tool sends a voice note too");
  const mp3 = path.join(state, "workspace", "clip.mp3"); execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=duration=7", mp3]);
  await sleep(1500); f = files.length; say("post the clip as voice");
  check(isNote(await until(() => files[f], 15000)), "a sound file sent with asVoice is a voice note");
  await sleep(1500); f = files.length; say("post the clip as a song");
  check((await until(() => files[f], 15000))?.name.endsWith(".mp3"), "...and without it stays the file it is");
  await sleep(1500);
};
if (only === "voice") { await voices(); console.log(bad ? `${bad} of ${n} FAILED` : `All ${n} checks passed.`); process.exitCode = bad ? 1 : 0; stop(); await sleep(4000); }
if (only === "groupvoice") {   // speech always on
  let f = files.length, k = from(); say("Claw, a question from a friend", { chat: GROUP, from: FRIEND, name: "Sam" });
  check(await until(() => said(/FRIEND answered/, k), 15000), "a friend's question in a group is answered in words"); await sleep(5000);
  check(log.slice(k).length === 1 && files.length === f, "...once, with no sound file and no note about files");
  k = from(); say("Claw, tell me a longer story", { chat: GROUP });
  check((await until(() => files[f], 15000))?.name === "Voice note 0:07.m4a" && files[f].chat === GROUP, "the owner's own question there is spoken");
  if (process.env.CALLS) console.log(JSON.stringify(log), JSON.stringify(files));
  console.log(bad ? `${bad} of ${n} FAILED` : `All ${n} checks passed.`); process.exitCode = bad ? 1 : 0; stop(); await sleep(4000);
}
if (only === "queue") {
  const slow = async () => { const n = from(); say("do the slow job please"); const c = await until(() => log.slice(n).find(l => l.buttons)); say(reply(c, "allow-once")); await sleep(1500); };
  let k = from(); say("/queue followup"); await until(() => log.length > k); await sleep(500);
  for (let i = 0; i < 6; i++) { k = from(); await slow(); say("make it Tuesday"); check(await until(() => said(/NOTED Tuesday/, k), 9000), `kept message ${i + 1} is answered`); await sleep(500); }
  stop(); await sleep(4000);
}
say("hello there");
check(await until(() => said(/ECHO hello/, 0)), "a plain message is answered");

let card = await ask();
const asked = card?.text ?? "";
check(card && card.chat === MAIN && /echo hello-from-bcb/.test(card.text), "a command that needs an OK: a card with buttons in the owner's chat, showing the whole command");
let k = from(), t = Date.now(); say(reply(card, "allow-once"));
check(await until(() => said(/RESULT[\s\S]*hello-from-bcb/, k), 20000), `Allow once: the waiting command runs (${((Date.now() - t) / 1000).toFixed(1)} s)`);
check(await until(() => /^✓ Allowed once/.test(card.text), 5000), "the card then says how it ended");
check(reply(card, "allow-once") === "Allow once" && !/\/approve/.test(asked), "no codes in the chat: a tap says just \"Allow once\"");

card = await ask(); k = from(); say(reply(card, "deny"));
check(await until(() => said(/RESULT/, k)), "Don't allow: the agent hears about it");
check(!said(/hello-from-bcb/, k) || /denied|not allowed/i.test(said(/RESULT/, k)?.text ?? ""), "...and the command didn't run");
check(await until(() => /^✕ Not allowed/.test(card.text), 5000), "...and the card says so");

check(!said(/Approval \S+ submitted/, 0), "no extra line about the approval: the card says it");

// Writing something else makes a card's buttons go away in the app, so it's shown again.
card = await ask(); k = from(); say("hello there, one more thing");
const again = await until(() => log.slice(k).find(l => l.buttons?.some(b => b.label === "Allow once")));
check(again && reply(again, "allow-once") === reply(card, "allow-once"), "the owner writes while a card waits: the card is shown again");
check(await until(() => card.text === "↓ Asked again below", 3000), "...and the old one says so");
k = from(); say(reply(again, "allow-once"));
check(await until(() => /^✓ Allowed once/.test(again.text) && said(/ECHO hello there/, k)), "...and still works: the task goes on, with what the owner added");
await sleep(1500);

// A message sent while a task is running reaches that task.
const slow = async () => { const n = from(); say("do the slow job please"); const c = await until(() => log.slice(n).find(l => l.buttons)); say(reply(c, "allow-once")); await sleep(1500); };
k = from(); await slow(); t = Date.now(); say("make it Tuesday");
check(await until(() => said(/NOTED Tuesday/, k), 15000), "a message sent mid-task reaches the task that's running");
await sleep(1500);
check(!said(/RESULT slow-done/, k), "...while it's still working, not after it");
check(log.slice(k).filter(l => /NOTED Tuesday|ECHO Tuesday/.test(l.text)).length === 1, "...and is answered once");

// "stop" ends the task at once.
k = from(); await slow(); t = Date.now(); say("stop");
check(await until(() => log.slice(k).find(l => /abort|stop/i.test(l.text) && !l.buttons), 5000), `"stop" is heard while a task runs (${((Date.now() - t) / 1000).toFixed(1)} s)`);
await sleep(7000); check(!said(/RESULT|NOTED/, k), "...and the task doesn't finish");

// The list for "/".
check(await until(() => reported[0], 10000), "the agent's commands are reported");
const names = reported[0]?.map(c => c.name) ?? [], sk = reported[0]?.findIndex(c => c.group === "skill");
check(names.slice(0, 8).join() === "new,status,model,stop,compact,think,usage,help" && !names.includes("approve") && !names.includes("side") && new Set(names).size === names.length, "...everyday ones first, none twice, none that cards do");
check(sk > 20 && reported[0].slice(sk).every(c => c.group === "skill") && reported[0].every(c => c.name.length <= 32 && c.description.length <= 120 && typeof c.takes_text === "boolean"), "...skills after them, all within the limits");
check(["new", "status", "model", "stop", "help"].every(n => reported[0].find(c => c.name === n)?.takes_text === false) && reported[0].find(c => c.name === "think")?.takes_text, "...a tap sends the everyday ones at once");
if (process.env.MENUS) console.log(reported[0]?.length, JSON.stringify(reported[0]).length, JSON.stringify(reported[0].slice(0, 3)));

// The model picker.
k = from(); say("/models"); let mu = await until(() => log.slice(k).find(l => l.buttons));
check(mu?.buttons?.some(b => b.label === "Sim" && b.reply === "Sim") && !/\/models? sim/.test(mu.text), "/models: the providers as buttons, in plain words");
k = from(); say("Sim"); mu = await until(() => log.slice(k).find(l => l.buttons));
check(mu?.buttons?.length === 6 && /^✓ .*(m1|Model One)/.test(mu.buttons[0].label) && mu.buttons[5].label === "More…", "a tap shows its models: the current one first, and More… when there are more than six");
k = from(); say("More…"); mu = await until(() => log.slice(k).find(l => l.buttons));
check(mu?.text === "More choices:" && mu.buttons.length === 4 && !mu.buttons.some(b => b.label === "More…"), "More… shows the rest");
const pick = mu?.buttons?.[1]; k = from(); say(pick?.reply ?? ""); const ans = await until(() => log.slice(k)[0]);
const m9 = [...(ans?.text ?? "").matchAll(/m[2-9]/g)][0]?.[0]; k = from(); say("hello there"); await until(() => said(/ECHO/, k));
check(m9 && calls.at(-1).model === m9 && !calls.some(c => lastUser(c.messages).includes(pick.label)), "a tap on a model switches to it, without bothering the agent");
k = from(); say("/model"); mu = await until(() => log.slice(k).find(l => l.buttons)); check(mu?.buttons?.[0]?.label === "Choose a model", "/model has a button to the list");
k = from(); say("hello there"); await until(() => said(/ECHO/, k)); k = from(); say("Choose a model"); await until(() => log.slice(k).length);
check(!log.slice(k).some(l => l.buttons), "once something else is written, the old menu's words are ordinary words again");
k = from(); say("/model sim/m1 -s"); await until(() => log.slice(k).length); await sleep(300);
if (process.env.MENUS) for (const l of log.filter(l => /model|provider/i.test(l.text))) console.log(JSON.stringify(l).slice(0, 700));

// A question from the agent: buttons, and the agent waits for the answer.
k = from(); say("help me plan dinner"); let q = await until(() => log.slice(k).find(l => /Which food/.test(l.text)));
check(q?.buttons?.map(b => b.label).join() === "Italian (Recommended),Thai" && q.buttons.every(b => b.reply === b.label), "a question: one button per choice, and a tap says the choice's own words");
check(q?.text === "Which food do you feel like tonight?\n\n• Italian (Recommended): The place on Main Street\n• Thai\n\nOr type your own answer.", "...with what the choices mean, and nothing about numbers");
k = from(); say("Thai"); check(await until(() => said(/RESULT[\s\S]*Thai/, k), 9000), "...a tap answers it, and the task goes on");
await sleep(800); check(log.slice(k).length === 1, "...with one reply");
k = from(); say("help me plan dinner"); await until(() => log.slice(k).find(l => /Which food/.test(l.text))); k = from(); say("Greek, near the park");
check(await until(() => said(/RESULT[\s\S]*Greek, near the park/, k), 9000), "...an answer of your own works too");
k = from(); say("help me plan dinner"); await until(() => log.slice(k).find(l => /Which food/.test(l.text))); k = from(); say("stop");
check(await until(() => said(/abort/i, k), 5000) && !said(/RESULT/, k), "...and so does stop");
k = from(); say("help me plan a trip"); q = await until(() => log.slice(k).find(l => /Where to/.test(l.text)));
check(q && !q.buttons && /June/.test(q.text), "several questions at once: as text"); k = from(); say("1. Sea\n2. July");
check(await until(() => said(/RESULT[\s\S]*Sea[\s\S]*July/, k), 9000), "...answered in one message");
await sleep(800);

// A group: a friend's message waits for the owner's request to be done, and never joins it.
k = from(); say("Claw, think it over", { chat: GROUP }); await sleep(1500); say("Claw, a question from a friend", { chat: GROUP, from: FRIEND, name: "Sam" });
check(await until(() => said(/FRIEND answered/, k), 20000), "a group: both people are answered");
const order = log.slice(k).filter(l => /THOUGHT|FRIEND/.test(l.text)).map(l => l.text.split(" ")[0]);
k = from(); say("Claw, help me plan dinner", { chat: GROUP });
check(await until(() => log.slice(k).find(l => l.chat === GROUP && /RESULT[\s\S]*in your reply/.test(l.text)), 9000) && !said(/Which food/, k), "a group: the agent is told to ask in its reply, and nobody waits");
check(order.join() === "THOUGHT,FRIEND" && !calls.some(c => { const u = lastUser(c.messages); return /think it over/.test(u) && /from a friend/.test(u); }), "...one after the other, never as one task");

// A command that needs an OK, asked for in a group: the card goes to the owner's own chat, never to the group.
k = from(); say("Claw, please run the command", { chat: GROUP }); card = await until(() => log.slice(k).find(l => l.buttons));
check(card?.chat === MAIN && !log.slice(k).some(l => l.chat === GROUP && (l.buttons || /hello-from-bcb/.test(l.text))), "a request made in a group: the card is in the owner's own chat, not the group");
say(reply(card, "allow-once"));
check(await until(() => log.slice(k).find(l => l.chat === GROUP && /RESULT/.test(l.text)), 15000), "...and the answer is in the group");
await sleep(1000);

// OpenClaw set to keep messages for later ("/queue followup"): it still gets answered, once.
k = from(); say("/queue followup"); await until(() => log.length > k); await sleep(500);
k = from(); await slow(); say("make it Tuesday");
check(await until(() => said(/NOTED Tuesday/, k), 20000) && said(/RESULT slow-done/, k), "queue mode followup: the task finishes first, then the message is answered");
k = from(); say("/queue default"); await until(() => log.length > k); await sleep(500);

// Power cut in the middle of a task.
k = from(); await slow(); k = from(); await crash();
check(await until(() => said(/RESUMED/, k), 30000), "after a power cut OpenClaw carries on with the task, and its answer reaches the chat");
await sleep(3000);
check(log.slice(k).filter(l => /RESUMED|ECHO|RESULT/.test(l.text)).length === 1 && !log.slice(k).some(l => l.buttons), "...once: the task isn't started a second time");
check(!log.slice(k).some(l => /not found|expired|unknown|no longer available/i.test(l.text)), "...and the old tap isn't used again");

// The saved place covers everything that was answered, and nothing is left open.
const saved = JSON.parse(fs.readFileSync(path.join(state, "bluechatbox", "credentials.json"), "utf8"));
const lastIn = Math.max(...msgs.filter(m => !m.is_mine && m.chat_id === MAIN).map(m => m.seq));
check(saved.cursors[MAIN] === lastIn && !Object.keys(saved.doneAhead ?? {}).length, "every message is marked as answered");
if (process.env.CALLS) for (const c of calls.slice(-9)) console.log("  call", c.at, c.messages.slice(-5).map(m => `${m.role}:${textOf(m).replace(/\s+/g, " ").slice(-90)}`).join(" || "));
console.log(log.map(l => `  [${l.at}] ${l.text.slice(0, 140).replace(/\n/g, " / ")}`).join("\n"));
console.log(bad ? `\n${bad} of ${n} checks FAILED` : `\nAll ${n} checks passed.`); process.exitCode = bad ? 1 : 0; stop();
