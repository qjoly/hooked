/*
 * Utility LLM calls: one prompt, one answer, no session left behind (digests, auto-tags, follow-up
 * suggestions, worktree branch names). Any engine with a `oneShot(provider, prompt, opts)` hook can
 * serve them; it answers { ok, text, error }, or { unavailable } to hand over to the next provider.
 *
 * Which provider: the caller's `provider` when set (a feature's own choice, e.g. digest.provider),
 * else settings.utilityProvider, then every provider not switched off whose
 * engine has the hook, in settings order (built-ins first: Claude Code, then pi, as before).
 * ACP agents have no hook: a call would open and bill a whole agent session.
 */
import { providerConfigs, getEngine } from './providers.js';
import { readSettings } from './settings.js';
import { objFromBraces } from './claudeJson.js';

// Providers to try, in order. `prefer` (a session's provider) goes first among its engine's.
export function utilityBackends(configs, { wanted = '', prefer = null, engineOf = getEngine } = {}) {
  const usable = configs.filter((p) => p.enabled !== 'off' && typeof engineOf(p.engine)?.oneShot === 'function');
  let list = usable;
  if (prefer && usable.some((p) => p.id === prefer.id)) {
    const rest = usable.filter((p) => p.id !== prefer.id);
    const at = rest.findIndex((p) => p.engine === prefer.engine);
    list = at < 0 ? [...rest, usable.find((p) => p.id === prefer.id)] : [...rest.slice(0, at), usable.find((p) => p.id === prefer.id), ...rest.slice(at)];
  }
  const first = list.find((p) => p.id === wanted);
  return first ? [first, ...list.filter((p) => p !== first)] : list;
}

/**
 * `model`: 'small' (Haiku, the pi provider's title model…), a model id the backend may take, or
 * none (its default). `json`: also parse the answer into `json`. `prefer`: a provider config.
 * `provider`: a provider id tried first, before settings.utilityProvider; when it cannot run the
 * call, the others take over as usual.
 * Resolves to { ok, text, error, provider, json? }; never throws.
 */
export async function oneShot(prompt, { purpose = 'utility', json = false, model = null, timeout = 120_000, prefer = null, provider = '' } = {}) {
  let wanted = typeof provider === 'string' ? provider : '';
  if (!wanted) {
    try { wanted = readSettings().utilityProvider || ''; } catch (_) { /* defaults */ }
  }
  const skipped = [];
  for (const p of utilityBackends(providerConfigs(), { wanted, prefer })) {
    let r;
    try {
      r = await getEngine(p.engine).oneShot(p, String(prompt || ''), { model, timeout, json, purpose });
    } catch (e) {
      r = { ok: false, error: (e && e.message) || String(e) };
    }
    if (r && r.unavailable) { skipped.push(`${p.id}: ${r.unavailable}`); continue; }
    const text = r && typeof r.text === 'string' ? r.text : '';
    const out = { ok: !!(r && r.ok), text, error: (r && r.error) || '', provider: p.id };
    if (json) out.json = objFromBraces(text);
    return out;
  }
  const error = 'no provider can run utility calls' + (skipped.length ? ` (${skipped.join('; ')})` : '');
  return { ok: false, text: '', error, provider: null, ...(json ? { json: null } : {}) };
}
