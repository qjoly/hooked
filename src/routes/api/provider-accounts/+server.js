// Sign-in of one provider, through its engine's `accounts` hook. GET ?provider=<id> lists its
// accounts (`&fresh=1` re-checks); POST { provider, action: 'login' (account?, apiKey?) |
// 'login-status' | 'login-input' | 'login-cancel' (id, text?) | 'logout' (account?) }.
import { json } from '@sveltejs/kit';
import { accountsFor } from '#lib/server/core.js';
import { fail, readJson } from '#lib/server/respond.js';

export async function GET({ url }) {
  const id = url.searchParams.get('provider') || '';
  const a = accountsFor(id);
  if (!a) return fail(404, `provider ${id || '(none)'} has no sign-in`);
  try {
    return json({ provider: id, ...(await a.accounts.list(a.provider, { fresh: url.searchParams.get('fresh') === '1' })) });
  } catch (e) {
    return fail(500, e?.message || 'account lookup failed');
  }
}

export async function POST({ request }) {
  const b = await readJson(request);
  if (!b || typeof b.action !== 'string') return fail(400, 'action required');
  const a = accountsFor(b.provider);
  if (!a) return fail(404, `provider ${b.provider || '(none)'} has no sign-in`);
  const { provider, accounts } = a;
  const login = (st) => (st ? json({ ok: true, login: st }) : fail(404, 'unknown login'));
  const call = (fn, ...args) => (typeof accounts[fn] === 'function' ? accounts[fn](...args) : null);
  try {
    switch (b.action) {
      case 'login': return login(await call('login', provider, { account: b.account, apiKey: !!b.apiKey }));
      case 'login-status': return login(await call('loginState', b.id));
      case 'login-input': return login(await call('answer', b.id, b.text));
      case 'login-cancel': return login(await call('cancel', b.id));
      case 'logout': return json({ ok: true, ...(await call('logout', provider, b.account)) });
      default: return fail(400, 'unknown action');
    }
  } catch (e) {
    return fail(e.code === 400 ? 400 : 500, e?.message || 'sign-in failed');
  }
}
