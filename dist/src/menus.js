import { saveCreds } from "./client.js";
const MAX = 6, KEEP = 200;
const MORE = "More\u2026";
const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
function tidy(items) {
  const seen = /* @__PURE__ */ new Set([MORE.toLowerCase()]);
  return items.slice(0, KEEP).map(({ label, reply }) => {
    const l = label.replace(/\s+/g, " ").trim();
    let out = l.length <= 40 ? l : l.slice(0, 39).trimEnd() + "\u2026";
    for (let n = 2; seen.has(out.toLowerCase()); n++) {
      const end = ` (${n})`;
      out = (l.length + end.length <= 40 ? l : l.slice(0, 39 - end.length).trimEnd() + "\u2026") + end;
    }
    seen.add(out.toLowerCase());
    return { label: out, reply };
  });
}
const menus = (creds) => creds.menus ??= {};
function open(creds, chatId, items, from = 0) {
  const rest = items.length - from, to = rest <= MAX ? items.length : from + MAX - 1;
  menus(creds)[chatId] = { items, from, to };
  try {
    saveCreds(creds);
  } catch {
  }
  const shown = items.slice(from, to).map((i) => ({ label: i.label, reply: i.label }));
  return to < items.length ? [...shown, { label: MORE, reply: MORE }] : shown;
}
function tap(creds, chatId, text) {
  const m = menus(creds)[chatId];
  if (!m) return void 0;
  delete menus(creds)[chatId];
  try {
    saveCreds(creds);
  } catch {
  }
  if (same(text, MORE) && m.to < m.items.length) return { more: { items: m.items, from: m.to } };
  const hit = m.items.slice(m.from, m.to).find((i) => same(i.label, text));
  return hit && hit.reply !== hit.label ? { command: hit.reply } : void 0;
}
const menu = (items) => items.length ? { bluechatbox: { menu: tidy(items) } } : null;
const providerName = (id) => ({ openai: "OpenAI", xai: "xAI", openrouter: "OpenRouter", "github-copilot": "GitHub Copilot", "claude-cli": "Claude CLI", lmstudio: "LM Studio", deepseek: "DeepSeek" })[id] ?? id.split(/[-_]/).map((w) => w && w[0].toUpperCase() + w.slice(1)).join(" ");
const providers = ({ providers: providers2 }) => menu((providers2 ?? []).map((p) => ({ label: providerName(String(p.id)), reply: `/models ${p.id}` })));
const modelCommands = {
  buildModelsMenuChannelData: providers,
  buildModelsProviderChannelData: providers,
  buildModelBrowseChannelData: () => menu([{ label: "Choose a model", reply: "/models" }]),
  buildModelsListChannelData: ({ provider, models, currentModel, modelNames }) => {
    const items = (models ?? []).map((id) => {
      const ref = `${provider}/${id}`, name = String(modelNames?.get?.(ref) ?? id);
      const now = currentModel === ref;
      return { label: now ? `\u2713 ${name}` : name, reply: `/model ${ref} -s`, order: now ? 0 : / — /.test(name) ? 2 : 1 };
    });
    return menu(items.sort((a, b) => a.order - b.order).map(({ label, reply }) => ({ label, reply })));
  }
};
export {
  MORE,
  modelCommands,
  open,
  tap,
  tidy
};
