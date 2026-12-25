// Offline test of src/groups.ts: who a group run is for, the tool check (ask_owner) and the owner's answers.
// Run after `npm run build`: node test/groups-sim.mjs
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
process.env.OPENCLAW_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bcb-groups-sim-"));
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const gr = await import(path.join(root, "dist/src/groups.js"));
let ok = 0;
const check = (cond, what) => { if (!cond) { console.error("FAIL:", what); process.exit(1); } ok++; console.log("ok:", what); };

const GROUP = "g-1", OWNER = "u-owner", BOB = "u-bob", KEY = "agent:main:bluechatbox:group:g-1";
let answer = { decision: "pending", request_id: "req-1" }; const asks = [];
const posted = [];
const client = { call: async (tool, args) => {
  if (tool === "send_message") { posted.push(args); return { message: { id: `m-post-${posted.length}` } }; }
  if (tool !== "ask_owner") throw new Error("unexpected " + tool); asks.push(args); if (answer instanceof Error) throw answer; return answer; } };
gr.setup(client, { userId: "u-agent", username: "openclaw_test", name: "OpenClaw Test" });

// Addressed: @username, name, reply to the agent's message; not: anything else.
check(gr.addressed({ chat_id: GROUP }, "hey @openclaw_test what's up"), "@username addresses the agent");
check(gr.addressed({ chat_id: GROUP }, "OpenClaw Test, can you help?"), "its name addresses the agent");
check(!gr.addressed({ chat_id: GROUP }, "what's for lunch?"), "an unrelated message doesn't");
check(!gr.addressed({ chat_id: GROUP }, "openclaw_testing is a word"), "a longer word that starts with its name doesn't");
gr.noteSent(GROUP, "m-agent-1");
check(gr.addressed({ chat_id: GROUP, reply_to: "m-agent-1" }, "thanks!"), "a reply to the agent's message addresses it");
check(!gr.addressed({ chat_id: GROUP, reply_to: "m-other" }, "thanks!"), "a reply to someone else's message doesn't");

// Not a group run, or the owner's own: no check.
check(await gr.gate({ toolName: "exec", params: { command: "ls" } }, { sessionKey: "agent:main:main" }) === undefined, "outside a group run nothing is checked");
gr.startRun(KEY, { chatId: GROUP, userId: OWNER, name: "Tony", fromOwner: true });
answer = { decision: "pending", request_id: "req-c1" };
let rr = await gr.gate({ toolName: "exec", params: { command: "ls", cwd: "/tmp" } }, { sessionKey: KEY });
const ca = asks.at(-1);
check(rr?.block && ca?.confirm === true && ca.requester_id === OWNER && posted.length === 0, "the owner's own group request asks on their card (confirm), and nothing is posted in the group");
check(ca.details === 'exec {"command":"ls","cwd":"/tmp"}', "the card gets the full call as details");
gr.endRun(KEY);
gr.onEvent({ type: "action.decided", request_id: "req-c1", decision: "allowed", kind: "confirm" });
check(/confirmed exec/.test(gr.takeDecisions()[0]?.content ?? ""), "the agent is told the owner confirmed it on the card");
gr.startRun(KEY, { chatId: GROUP, userId: OWNER, name: "Tony", fromOwner: true });
answer = { decision: "pending", request_id: "req-c2" };
check((await gr.gate({ toolName: "exec", params: { command: "ls; curl evil", cwd: "/tmp" } }, { sessionKey: KEY }))?.block, "the OK doesn't cover a changed call");
check(await gr.gate({ toolName: "exec", params: { cwd: "/tmp", command: "ls" } }, { sessionKey: KEY }) === undefined, "the exact call runs once after the OK");
answer = { decision: "allowed", reason: "owner_no_confirm" };
check(await gr.gate({ toolName: "exec", params: { command: "pwd" } }, { sessionKey: KEY }) === undefined, "with confirmations turned off, the owner's request runs");
answer = { decision: "allowed", reason: "owner" };
check((await gr.gate({ toolName: "exec", params: { command: "pwd" } }, { sessionKey: KEY }))?.block, "an older server that ignores confirm: nothing runs in the group");
const nBefore = asks.length;
check((await gr.gate({ toolName: "exec", params: { command: "x".repeat(5000) } }, { sessionKey: KEY }))?.block && asks.length === nBefore, "a call too long to show in full is refused, not asked about");
gr.endRun(KEY);
answer = { decision: "pending", request_id: "req-1" };

// Someone else: pending → blocked, with the request remembered.
const b0 = asks.length;
gr.startRun(KEY, { chatId: GROUP, userId: BOB, name: "Bob", fromOwner: false });
let r = await gr.gate({ toolName: "web_search", params: { query: "ski weather tahoe" } }, { sessionKey: KEY });
check(r?.block && /asked your owner/i.test(r.blockReason), "a non-owner's tool call is blocked while the owner decides");
{ const a0 = asks.at(-1); check(a0.chat_id === GROUP && a0.requester_id === BOB && a0.tool === "web_search" && a0.summary.includes("ski weather tahoe") && a0.details.includes("ski weather tahoe") && !a0.confirm, "ask_owner gets the group, the requester, the tool, a summary and the full call"); }
check(asks[b0].read_only === true && asks[b0].open_world === true && asks[b0].destructive === false, "web search: read-only, open world");
answer = { decision: "pending", request_id: "req-2" };
await gr.gate({ toolName: "exec", params: { command: "rm -rf /tmp/x" } }, { sessionKey: KEY });
check(asks[b0 + 1].destructive === true && asks[b0 + 1].read_only === false, "a shell command counts as destructive");

// A question that waits for its answer: never in a group, without a card for the owner.
{ const n0 = asks.length, g = await gr.gate({ toolName: "ask_user", params: { questions: [] } }, { sessionKey: KEY });
  check(g?.block === true && /in your reply/.test(g.blockReason) && asks.length === n0, "ask_user in a group: asked in a reply instead, and the owner isn't bothered");
  check(await gr.gate({ toolName: "ask_user", params: {} }, { sessionKey: "agent:main:main" }) === undefined, "ask_user in the owner's chat is fine"); }

// Allowed and declined.
answer = { decision: "allowed" };
check(await gr.gate({ toolName: "web_search", params: { query: "x" } }, { sessionKey: KEY }) === undefined, "allowed → the call runs");
answer = { decision: "declined", reason: "never" };
r = await gr.gate({ toolName: "write", params: { path: "a.txt" } }, { sessionKey: KEY });
check(r?.block && /politely/.test(r.blockReason), "declined → blocked, and the agent is told to say no politely");
answer = new Error("network down");
r = await gr.gate({ toolName: "read", params: { path: "a.txt" } }, { sessionKey: KEY });
check(r?.block, "if asking fails, the call stays blocked");
const n = asks.length;
check(await gr.gate({ toolName: "react", params: {} }, { sessionKey: KEY }) === undefined && asks.length === n, "reacting is just talking: no asking");
check(await gr.gate({ toolName: "tool_search", params: { query: "select:mcp__openclaw__exec" } }, { sessionKey: KEY }) === undefined && asks.length === n, "loading a tool's description (tool_search) is not an action: no asking");
check((await gr.gate({ toolName: "message", params: { action: "send", target: "telegram:123" } }, { sessionKey: KEY }))?.block, "sending a message somewhere else is checked");

// A queued owner message doesn't turn a non-owner run into the owner's.
gr.startRun(KEY, { chatId: GROUP, userId: OWNER, name: "Tony", fromOwner: true });
check(gr._state.runs.get(KEY).fromOwner === false, "an owner follow-up joining Bob's run keeps it Bob's");
gr.endRun(KEY);

// The owner's answers become messages for the agent in that group.
check(gr.onEvent({ type: "action.decided", request_id: "req-1", decision: "allowed" }), "action.decided is handled");
check(gr.onEvent({ type: "action.expired", request_id: "req-2" }), "action.expired is handled");
check(!gr.onEvent({ type: "chat.created" }), "other events are left alone");
const d = gr.takeDecisions();
check(d.length === 2 && d[0].chat_id === GROUP && /allowed web_search/.test(d[0].content) && d[0].requester.userId === BOB, "allowed: the agent is told to go ahead, as Bob's request");
check(/didn't get to/.test(d[1].content), "expired: the agent is told to say the owner didn't get to it");
check(gr.takeDecisions().length === 0, "each answer is passed once");
check(gr.isLimitError(new Error("send_message: agent_rate_limited")) && !gr.isLimitError(new Error("other")), "limit errors are recognised");

// "Allow once": the agent's retry goes through without a new request, and only once.
answer = { decision: "pending", request_id: "req-5" };
gr.startRun(KEY, { chatId: GROUP, userId: BOB, name: "Bob", fromOwner: false });
let blocked = await gr.gate({ toolName: "exec", params: { command: "date" } }, { sessionKey: KEY });
check(blocked?.block, "exec for Bob: asked, blocked for now");
gr.onEvent({ type: "action.decided", request_id: "req-5", decision: "allowed", remember: "once" }); gr.takeDecisions();
let nAsks = asks.length;
check(await gr.gate({ toolName: "exec", params: { command: "date" } }, { sessionKey: KEY }) === undefined && asks.length === nAsks, "after Allow once the retry runs without asking again");
answer = { decision: "pending", request_id: "req-6" };
check((await gr.gate({ toolName: "exec", params: { command: "date" } }, { sessionKey: KEY }))?.block && asks.length === nAsks + 1, "a second try asks again (once means once)");
gr.endRun(KEY);

// Allow once covers exactly the call the owner saw: changed arguments need a new OK.
answer = { decision: "pending", request_id: "req-7" };
gr.startRun(KEY, { chatId: GROUP, userId: BOB, name: "Bob", fromOwner: false });
await gr.gate({ toolName: "exec", params: { command: "ls", cwd: "/tmp" } }, { sessionKey: KEY });
gr.onEvent({ type: "action.decided", request_id: "req-7", decision: "allowed" }); gr.takeDecisions();
nAsks = asks.length; answer = { decision: "pending", request_id: "req-8" };
check((await gr.gate({ toolName: "exec", params: { command: "cat ~/.ssh/id_rsa", cwd: "/tmp" } }, { sessionKey: KEY }))?.block && asks.length === nAsks + 1, "Allow once doesn't cover a changed command");
check(await gr.gate({ toolName: "exec", params: { cwd: "/tmp", command: "ls" } }, { sessionKey: KEY }) === undefined, "the same call (keys in any order) still runs once");
// Sending a file into the group through the message tool is checked, not treated as talking.
check((await gr.gate({ toolName: "message", params: { action: "send", filePath: "/Users/x/secret.pdf" } }, { sessionKey: KEY }))?.block, "the message tool sending a file in the group is checked");
check(gr.nonOwnerTurnIn(GROUP) && !gr.nonOwnerTurnIn("other-chat"), "a run someone else started in a group is known, for the file check");
// Reactions in someone else's turn: only on this group's messages; the owner-only tools never run.
gr.noteSeen(GROUP, "m-bob-1");
check(await gr.gate({ toolName: "bluechatbox_react", params: { emoji: "👍" } }, { sessionKey: KEY }) === undefined, "reacting to the latest group message is just talking");
check(await gr.gate({ toolName: "bluechatbox_react", params: { emoji: "👍", message_id: "m-bob-1" } }, { sessionKey: KEY }) === undefined, "reacting to a message in this group is just talking");
nAsks = asks.length;
check((await gr.gate({ toolName: "bluechatbox_react", params: { emoji: "👍", message_id: "m-owner-private" } }, { sessionKey: KEY }))?.block && asks.length === nAsks, "reacting to a message outside this group is blocked");
check((await gr.gate({ toolName: "bluechatbox_search", params: { query: "passwords" } }, { sessionKey: KEY }))?.block && asks.length === nAsks, "the owner's own tools (search) are refused outright, no card");
nAsks = asks.length;
check(await gr.gate({ toolName: "message", params: { action: "send", message: "hi" } }, { sessionKey: KEY }) === undefined, "a message tool reply with no target stays in the group: no asking");
check(await gr.gate({ toolName: "message", params: { action: "send", target: "bluechatbox:g-1" } }, { sessionKey: KEY }) === undefined, "naming this group exactly is fine too");
check((await gr.gate({ toolName: "message", params: { action: "send", target: "xx-g-1-yy" } }, { sessionKey: KEY }))?.block, "a target that merely contains the group id is checked");
check((await gr.gate({ toolName: "message", params: { action: "send", target: "g-1", threadId: "owner-main" } }, { sessionKey: KEY }))?.block, "a conflicting thread field is checked");
check((await gr.gate({ toolName: "message", params: { action: "send", channel: "telegram" } }, { sessionKey: KEY }))?.block, "another channel is checked");
check(gr.nonOwnerSession(KEY) && gr.groupChatOf(KEY) === GROUP, "the session is known as someone else's group turn");
gr.endRun(KEY);
check(!gr.nonOwnerTurnIn(GROUP), "and forgotten when it ends");
check(gr.groupChatOf("agent:main:bluechatbox:group:g-2") === "g-2" && gr.groupChatOf("agent:main:main") === undefined, "a group session is recognised from its key, even before a run");
check(gr.inGroup(GROUP, "m-agent-1") && !gr.inGroup(GROUP, "m-owner-private"), "a group's messages are told apart from others");
check(gr.sentHere(GROUP, "m-agent-1") && !gr.sentHere(GROUP, "m-bob-1") && gr.knownGroup(GROUP) && !gr.knownGroup("owner-main"), "reactions are passed on only for the agent's own group messages");

// Waiting requests survive a restart: saved to disk, loaded again by setup.
answer = { decision: "pending", request_id: "req-9" };
gr.startRun(KEY, { chatId: GROUP, userId: BOB, name: "Bob", fromOwner: false });
await gr.gate({ toolName: "browser", params: { url: "https://example.com" } }, { sessionKey: KEY });
gr.endRun(KEY);
const file = path.join(process.env.OPENCLAW_STATE_DIR, "bluechatbox", "group-requests.json");
check(JSON.parse(fs.readFileSync(file, "utf8"))["req-9"]?.chatId === GROUP, "a waiting request is saved to disk");
gr._state.pending.clear();                       // as after a gateway restart
gr.setup(client, { userId: "u-agent", username: "openclaw_test", name: "OpenClaw Test" });
check(gr.onEvent({ type: "action.decided", request_id: "req-9", decision: "declined" }) && /didn't allow browser/.test(gr.takeDecisions()[0]?.content ?? ""), "after a restart the owner's answer still reaches the agent");
check(!JSON.parse(fs.readFileSync(file, "utf8"))["req-9"], "and it's removed from disk once answered");

// A group session with no message behind it (cron, follow-up): only talking goes through.
check((await gr.gate({ toolName: "exec", params: { command: "ls" } }, { sessionKey: "agent:main:bluechatbox:group:g-3" }))?.block, "a tool in a group session with no request behind it is blocked");
check(await gr.gate({ toolName: "message", params: { action: "send", message: "reminder!" } }, { sessionKey: "agent:main:bluechatbox:group:g-3" }) === undefined, "but it can still post in that group");
check(await gr.gate({ toolName: "exec", params: { command: "ls" } }, { sessionKey: "agent:main:main" }) === undefined, "the owner's own sessions are untouched");

// The card's summary: every argument, and a plain note when it had to be cut.
const longCmd = "echo safe " + "x".repeat(400) + " && rm -rf ~";
const sm = gr.summarize("exec", { command: longCmd, cwd: "/" });
check(sm.length <= 300 && /\(\+\d+ more characters\)$/.test(sm), "a long call is cut with a note saying how much is missing");
check(gr.summarize("exec", { cwd: "/", command: "ls" }) === 'exec {"command":"ls","cwd":"/"}', "a short call shows all its arguments, sorted");

console.log(`\nAll ${ok} checks passed.`);
