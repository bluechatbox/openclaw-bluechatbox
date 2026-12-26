import { createRequire } from "node:module";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
const need = createRequire(import.meta.url);
const load = (name) => {
  try {
    return need(`openclaw/plugin-sdk/${name}`);
  } catch {
    return {};
  }
};
const registry = load("native-command-registry"), skillSdk = load("skill-commands-runtime");
const FIRST = ["new", "status", "model", "stop", "compact", "think", "usage", "help"];
const HIDDEN = /* @__PURE__ */ new Set(["approve", "activation", "send"]);
const AT_ONCE = /* @__PURE__ */ new Set(["new", "status", "model", "stop", "compact", "help", "usage", "whoami", "commands"]);
const line = (t, n) => {
  const s = String(t ?? "").replace(/\s+/g, " ").trim();
  return s.length <= n ? s : s.slice(0, n - 1).trimEnd() + "\u2026";
};
function arrange(specs, skills) {
  const out = [], seen = /* @__PURE__ */ new Set();
  for (const s of specs) {
    const name = String(s?.name ?? "").toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name) || s.isAlias || HIDDEN.has(name) || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, description: line(s.description, 120), takes_text: !!s.acceptsArgs && !AT_ONCE.has(name), group: skills.has(name) ? "skill" : "command" });
  }
  const rank = (c) => c.group === "skill" ? 1e3 : FIRST.includes(c.name) ? FIRST.indexOf(c.name) : 100;
  return out.map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || (a.c.group === "skill" ? a.c.name.localeCompare(b.c.name) : a.i - b.i)).map((x) => x.c).slice(0, 150);
}
function collect(cfg, ownerChatId) {
  if (typeof registry.listNativeCommandSpecsForConfig !== "function" || cfg?.commands?.text === false) return null;
  let skills = [];
  try {
    const { agentId } = resolveAgentRoute({ cfg, channel: "bluechatbox", accountId: "default", peer: { kind: "direct", id: ownerChatId } });
    skills = skillSdk.listSkillCommandsForAgents?.({ cfg, agentIds: [agentId] }) ?? [];
  } catch {
  }
  const specs = registry.listNativeCommandSpecsForConfig(cfg, { skillCommands: skills, provider: "bluechatbox" });
  return arrange(specs, new Set(skills.map((s) => String(s.name).toLowerCase())));
}
export {
  arrange,
  collect
};
