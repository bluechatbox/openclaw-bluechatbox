// The agent's commands (/new, /status, its skills…), reported to BlueChatBox so the owner's apps can list them when
// they type "/". Only when BlueChatBox says it takes them (whoami: features.command_list). In an encrypted chat the
// list goes encrypted (e2e.ts), as job titles do.
import { createRequire } from "node:module";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";

const need = createRequire(import.meta.url);
const load = (name: string): any => { try { return need(`openclaw/plugin-sdk/${name}`); } catch { return {}; } };
const registry = load("native-command-registry"), skillSdk = load("skill-commands-runtime");

export type Command = { name: string; description: string; takes_text: boolean; group: "command" | "skill" };
// Everyday ones first; the rest follow in OpenClaw's own order, then skills by name.
const FIRST = ["new", "status", "model", "stop", "compact", "think", "usage", "help"];
// Done by cards, or about groups and delivery rather than something to ask for.
const HIDDEN = new Set(["approve", "activation", "send"]);
// Words can follow these, but they hardly ever do: a tap sends them at once. (/model then shows its buttons.)
const AT_ONCE = new Set(["new", "status", "model", "stop", "compact", "help", "usage", "whoami", "commands"]);
const line = (t: unknown, n: number) => { const s = String(t ?? "").replace(/\s+/g, " ").trim(); return s.length <= n ? s : s.slice(0, n - 1).trimEnd() + "…"; };

export function arrange(specs: any[], skills: Set<string>): Command[] {
  const out: Command[] = [], seen = new Set<string>();
  for (const s of specs) {
    const name = String(s?.name ?? "").toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name) || s.isAlias || HIDDEN.has(name) || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, description: line(s.description, 120), takes_text: !!s.acceptsArgs && !AT_ONCE.has(name), group: skills.has(name) ? "skill" : "command" });
  }
  const rank = (c: Command) => c.group === "skill" ? 1000 : FIRST.includes(c.name) ? FIRST.indexOf(c.name) : 100;
  return out.map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || (a.c.group === "skill" ? a.c.name.localeCompare(b.c.name) : a.i - b.i)).map(x => x.c).slice(0, 150);
}

/** The commands of the agent behind the owner's chat, or null when this OpenClaw can't say. */
export function collect(cfg: any, ownerChatId: string): Command[] | null {
  if (typeof registry.listNativeCommandSpecsForConfig !== "function" || cfg?.commands?.text === false) return null;
  let skills: any[] = [];
  try {
    const { agentId } = resolveAgentRoute({ cfg, channel: "bluechatbox", accountId: "default", peer: { kind: "direct", id: ownerChatId } } as any);
    skills = skillSdk.listSkillCommandsForAgents?.({ cfg, agentIds: [agentId] }) ?? [];
  } catch { /* its own commands still go */ }
  const specs = registry.listNativeCommandSpecsForConfig(cfg, { skillCommands: skills, provider: "bluechatbox" });
  return arrange(specs, new Set(skills.map(s => String(s.name).toLowerCase())));
}
