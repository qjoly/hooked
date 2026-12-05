// Providers on the client side: labels, badges, colours and capabilities of every provider the
// server knows (built-ins plus custom ones from settings.json — cf.
// server/providers.js, docs/providers.md). The list arrives with /api/sessions (`providerList`)
// and from /api/providers after a settings change; until then the built-ins fall back to the
// defaults below, so nothing renders blank on a cold load.
//
// The list is kept module-level (plain JS, importable from tests and from format.js). Components
// that must re-render when it changes pass `data.providerList` explicitly (the `list` argument),
// which makes their $derived track it.
//
// `p` (the second shape used here) is data.providers = { [id]: enabled } from /api/sessions.

const ALL_CAPS = [
  'permissions', 'questions', 'plan', 'modes', 'autoApprove', 'models', 'effort', 'resume', 'fork',
  'forkAtMessage', 'worktree', 'ephemeral', 'images', 'todos', 'subagents', 'backgroundJobs', 'workflows',
  'screenshots', 'subSessions', 'trace', 'search', 'trash', 'rateLimits', 'promptCache', 'commands',
  'skills', 'mcp', 'mcpLogin', 'memory', 'plugins', 'remoteControl', 'account', 'accounts', 'profiles',
  'artifacts',
];
const caps = (on) => Object.fromEntries(ALL_CAPS.map((k) => [k, on.includes(k)]));

// Defaults mirroring the server's built-in engines (used before the list arrives).
const FALLBACK = {
  claude: {
    id: 'claude', engine: 'claude', label: 'Claude', short: 'cc', color: null, mcpKind: 'claude', skillsKind: 'claude',
    isDefault: true, legacy: true, settingsDefaults: true, hiddenModelsSetting: 'hiddenModels',
    capabilities: caps(ALL_CAPS.filter((k) => k !== 'accounts')),
  },
  pi: {
    id: 'pi', engine: 'pi', label: 'Pi', short: 'pi', color: null, mcpKind: 'pi', skillsKind: 'pi', hiddenModelsSetting: 'hiddenPiModels',
    capabilities: caps(['models', 'effort', 'resume', 'fork', 'forkAtMessage', 'worktree', 'trace', 'search', 'trash', 'promptCache', 'commands', 'skills', 'mcp', 'accounts']),
  },
};

let LIST = [];

export function setProviderList(list) {
  if (Array.isArray(list)) LIST = list;
}

export function providerListAll(list = LIST) {
  return list && list.length ? list : Object.values(FALLBACK);
}

// The provider of records that name none (sessions, requests from before providers existed).
export function legacyProviderId(list = LIST) {
  const all = providerListAll(list);
  return (all.find((p) => p.legacy) || Object.values(FALLBACK).find((p) => p.legacy)).id;
}

// The server's default provider for a new session (settings.defaultProvider when usable).
export function defaultProviderId(list = LIST) {
  const all = providerListAll(list);
  return (all.find((p) => p.isDefault) || all.find((p) => p.legacy) || all[0]).id;
}

// Info of one provider: from the server list, else the built-in fallback, else a neutral entry
// derived from the id (a session of a provider that was since removed from the settings).
// No id: the provider of records that name none.
export function providerInfo(id, list = LIST) {
  const pid = id || legacyProviderId(list);
  const hit = (list || []).find((p) => p.id === pid);
  if (hit) return hit;
  if (FALLBACK[pid]) return FALLBACK[pid];
  const label = pid.split('-').map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
  return { id: pid, engine: null, label, short: pid.slice(0, 2), color: null, capabilities: caps([]) };
}

export const providerLabel = (id, list = LIST) => providerInfo(id, list).label;
export const providerShort = (id, list = LIST) => providerInfo(id, list).short || String(id || '').slice(0, 2);
export const providerColor = (id, list = LIST) => providerInfo(id, list).color || null;
export const providerEngine = (id, list = LIST) => providerInfo(id, list).engine || null;
// Badges stay neutral for the default provider and stand out for the others.
export const isDefaultProvider = (id, list = LIST) => providerInfo(id, list).id === defaultProviderId(list);

// Inline style of a provider badge: its configured colour, if any (`--prov`, cf. .prov-badge).
export function providerBadgeStyle(id, list = LIST) {
  const c = providerColor(id, list);
  return c ? `--prov:${c}` : '';
}

// Does provider `id` support capability `cap`? (cf. CAPABILITY_KEYS in server/providerConfig.js)
export function can(id, cap, list = LIST) {
  const c = providerInfo(id, list).capabilities;
  return !!(c && c[cap]);
}

// Some enabled provider has capability `cap` (an extension's `requiresCapability`); none asked: true.
export function anyProviderCan(p, cap, list = LIST) {
  return !cap || enabledProviderIds(p, list).some((id) => can(id, cap, list));
}

// The Claude account (5h / 7d quotas, account, memory, 5 h window, Claude Code settings) is in
// use: an enabled provider declares the `account` capability (the claude provider, or Claude
// through pi-claude-bridge: same subscription).
export function usesClaudeAccount(p, list = LIST) {
  return anyProviderCan(p, 'account', list);
}

// Models hidden from a provider's pickers: the list its engine's providers share (a settings key,
// Settings → Visible models), plus its own `hiddenModels`.
export function hiddenModelsFor(id, settings, list = LIST) {
  const info = providerInfo(id, list);
  const shared = info.hiddenModelsSetting && settings ? settings[info.hiddenModelsSetting] : null;
  return [...(Array.isArray(shared) ? shared : []), ...(info.hiddenModels || [])];
}

// Ids of the enabled providers, in settings order.
export function enabledProviderIds(p, list = LIST) {
  const order = providerListAll(list).map((x) => x.id);
  const ids = Object.keys(p || {}).filter((k) => p[k]);
  return [...order.filter((k) => ids.includes(k)), ...ids.filter((k) => !order.includes(k))];
}

// Per-session badges and the provider picker only make sense with more than one provider enabled:
// with a single one, a pill would teach nothing.
export function multiProvider(p) {
  return Object.values(p || {}).filter(Boolean).length > 1;
}

// Provider of a NEW session: the user's choice when it is enabled, else the server's default when
// enabled, else the first enabled one, else the default anyway.
export function effectiveProvider(p, wanted, list = LIST) {
  if (wanted && p && p[wanted]) return wanted;
  const def = defaultProviderId(list);
  if (p && p[def]) return def;
  return enabledProviderIds(p, list)[0] || def;
}
