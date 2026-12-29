import http from "node:http";
// A stand-in BlueChatBox: `st.mode` says how it treats this agent, `st.status` what a refused call is told: "removed", "once" (removed, but only the first time), "busy" or "old" (today's plain refusal).
export const st = { mode: "ok", status: "old", greetings: undefined, calls: [], tokens: 0, ids: [], signups: 0 };
// What the owner wrote before the agent started for the first time (st.early), and where the plugin then starts reading.
export const EARLY = [{ id: "early", chat_id: "new-chat", seq: 2, content: "hi", sender: { user_id: "o", name: "Koala" } }];
export const firstLook = () => st.calls.find(c => c.n === "wait_for_messages" && c.a?.after_seq_by_chat)?.a.after_seq_by_chat;
export const jwt = sub => `h.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.s`;
const J = (res, code, o) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
const body = req => new Promise(r => { let s = ""; req.on("data", d => s += d); req.on("end", () => { try { r(JSON.parse(s)); } catch { r({}); } }); });
const says = () => { if (st.status !== "once") return st.status; st.status = "old"; return "removed"; };
export const server = http.createServer(async (req, res) => {
  const b = await body(req);
  if (req.url === "/agent/identity") { st.signups++; st.mode = "ok"; return J(res, 200, { credentials: { access_token: jwt("new-agent"), refresh_token: "r2", expires_in: 3600 }, claim: { code: "c", claim_uri: "https://x/c" } }); }
  if (req.url === "/agent/token") {
    st.tokens++; st.ids.push(b.user_id);
    if (st.mode === "ok") return J(res, 200, { access_token: jwt(b.user_id ?? "?"), refresh_token: "r", expires_in: 3600 });
    const s = says(); return s === "busy" || st.mode === "down" ? J(res, 503, { error: "temporarily_unavailable" }) : J(res, 400, { error: s === "removed" && b.user_id ? "agent_removed" : "invalid_grant" });
  }
  if (st.mode === "down") return J(res, 502, { error: "bad gateway" });
  if (b.method === "initialize") return J(res, 200, { jsonrpc: "2.0", id: b.id, result: {} });
  if (b.id === undefined) { res.writeHead(202); return res.end(); }
  const n = b.params?.name; st.calls.push({ n, a: b.params?.arguments });
  if (st.mode === "refused") return J(res, 200, { jsonrpc: "2.0", id: b.id, result: { isError: true, content: [{ type: "text", text: { removed: "agent_removed: this account no longer exists on BlueChatBox.", busy: "BlueChatBox couldn't check your sign-in just now. Try again in a moment.", old: "Connect through OAuth (app sign-in tokens aren't accepted), or use an AI-agent account from /agent/identity" }[says()] }] } });
  const own = n === "e2e" ? st.e2e : n === "list_owner_chats" ? st.list : undefined;   // a test's own answers
  if (own) { let v; try { v = { structuredContent: own(b.params?.arguments ?? {}) }; } catch (e) { v = { isError: true, content: [{ type: "text", text: e.message }] }; } return J(res, 200, { jsonrpc: "2.0", id: b.id, result: v }); }
  if (n === "wait_for_messages") await new Promise(r => setTimeout(r, 40));
  const out = { whoami: { user_id: "a", name: "Fox", claimed: true, owner: { user_id: "o", name: "Koala" }, features: {} }, wait_for_messages: { messages: (st.early ?? []).filter(m => m.seq > (b.params?.arguments?.after_seq_by_chat?.[m.chat_id] ?? 0)) }, open_owner_dm: { chat_id: "new-chat", ...(st.greetings ? { greetings: st.greetings } : {}) }, e2e: { available: false }, send_message: { message: { id: "m" } }, list_owner_chats: { chats: [] } }[n] ?? {};
  J(res, 200, { jsonrpc: "2.0", id: b.id, result: { structuredContent: out } });
});
export const listen = () => new Promise(r => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${server.address().port}`)));
