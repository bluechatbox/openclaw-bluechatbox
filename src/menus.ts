// Menus the owner taps through: OpenClaw's model picker (/model, /models) and other lists of choices.
//
// BlueChatBox shows up to six buttons under a message, and a tap goes out as the owner's own words. So a long list
// comes a few at a time with "More…", and a button says what it means ("Claude Opus 5.5") rather than the command
// behind it ("/model anthropic/claude-opus-5-5 -s"). This file remembers what the words stand for.
//
// A menu is open for the owner's next message only, as the buttons are in the app.
import { type Creds, saveCreds } from "./client.js";

export type Item = { label: string; reply: string };
type Open = { items: Item[]; from: number; to: number };
const MAX = 6, KEEP = 200;
export const MORE = "More…";
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Labels of up to 40 characters, no two alike, and none that reads as "More…". */
export function tidy(items: Item[]): Item[] {
  const seen = new Set<string>([MORE.toLowerCase()]);
  return items.slice(0, KEEP).map(({ label, reply }) => {
    const l = label.replace(/\s+/g, " ").trim();
    let out = l.length <= 40 ? l : l.slice(0, 39).trimEnd() + "…";
    for (let n = 2; seen.has(out.toLowerCase()); n++) { const end = ` (${n})`; out = (l.length + end.length <= 40 ? l : l.slice(0, 39 - end.length).trimEnd() + "…") + end; }
    seen.add(out.toLowerCase());
    return { label: out, reply };
  });
}

const menus = (creds: Creds): Record<string, Open> => ((creds as any).menus ??= {});

/** The buttons for a list, from its first item or the given one; from now on the owner's next message may be a tap. */
export function open(creds: Creds, chatId: string, items: Item[], from = 0): Item[] {
  const rest = items.length - from, to = rest <= MAX ? items.length : from + MAX - 1;
  menus(creds)[chatId] = { items, from, to };
  try { saveCreds(creds); } catch {}
  const shown = items.slice(from, to).map(i => ({ label: i.label, reply: i.label }));
  return to < items.length ? [...shown, { label: MORE, reply: MORE }] : shown;
}

/** What the owner's message means when a menu is open in that chat. Any message closes the menu. */
export function tap(creds: Creds, chatId: string, text: string): { command?: string; more?: { items: Item[]; from: number } } | undefined {
  const m = menus(creds)[chatId];
  if (!m) return undefined;
  delete menus(creds)[chatId];
  try { saveCreds(creds); } catch {}
  if (same(text, MORE) && m.to < m.items.length) return { more: { items: m.items, from: m.to } };
  const hit = m.items.slice(m.from, m.to).find(i => same(i.label, text));
  return hit && hit.reply !== hit.label ? { command: hit.reply } : undefined;
}

/* ------------------------------------------------------------------ OpenClaw's model picker */
const menu = (items: Item[]) => items.length ? { bluechatbox: { menu: tidy(items) } } : null;
const providerName = (id: string) => ({ openai: "OpenAI", xai: "xAI", openrouter: "OpenRouter", "github-copilot": "GitHub Copilot", "claude-cli": "Claude CLI", lmstudio: "LM Studio", deepseek: "DeepSeek" } as Record<string, string>)[id]
  ?? id.split(/[-_]/).map(w => w && w[0].toUpperCase() + w.slice(1)).join(" ");
const providers = ({ providers }: any) => menu((providers ?? []).map((p: any) => ({ label: providerName(String(p.id)), reply: `/models ${p.id}` })));

/** What OpenClaw calls to turn its model lists into something a channel can show (Telegram does the same). */
export const modelCommands = {
  buildModelsMenuChannelData: providers,
  buildModelsProviderChannelData: providers,
  buildModelBrowseChannelData: () => menu([{ label: "Choose a model", reply: "/models" }]),
  buildModelsListChannelData: ({ provider, models, currentModel, modelNames }: any) => {
    const items = (models ?? []).map((id: string) => {
      const ref = `${provider}/${id}`, name = String(modelNames?.get?.(ref) ?? id);
      const now = currentModel === ref;
      // "Sign-in needed — …": listed last, since it can't be used yet.
      return { label: now ? `✓ ${name}` : name, reply: `/model ${ref} -s`, order: now ? 0 : / — /.test(name) ? 2 : 1 };
    });
    return menu(items.sort((a: any, b: any) => a.order - b.order).map(({ label, reply }: Item) => ({ label, reply })));
  },
};
