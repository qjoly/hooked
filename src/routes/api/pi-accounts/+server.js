// pi's model-provider logins (server/piAccounts.js), kept for the desktop and mobile apps: the
// dashboard uses /api/provider-accounts. GET lists them (`?fresh=1` re-checks);
// POST { action: 'login', profile, provider, apiKey? } | 'login-status' | 'login-input' |
// 'login-cancel' ({ id, text? }) | 'logout' ({ profile, provider }).
import { json } from '@sveltejs/kit';
import { piAccounts, startPiLogin, piLoginStatus, sendPiLoginInput, cancelPiLogin, piLogout } from '#lib/server/core.js';
import { fail, readJson } from '#lib/server/respond.js';

export async function GET({ url }) {
  try {
    return json({ profiles: await piAccounts({ fresh: url.searchParams.get('fresh') === '1' }) });
  } catch (e) {
    return fail(500, e?.message || 'pi lookup failed');
  }
}

export async function POST({ request }) {
  const b = await readJson(request);
  if (!b || typeof b.action !== 'string') return fail(400, 'action required');
  const login = (st) => (st ? json({ ok: true, login: st }) : fail(404, 'unknown login'));
  try {
    switch (b.action) {
      case 'login': return json({ ok: true, login: await startPiLogin(b.profile, b.provider, { apiKey: !!b.apiKey }) });
      case 'login-status': return login(piLoginStatus(b.id));
      case 'login-input': return login(sendPiLoginInput(b.id, b.text));
      case 'login-cancel': return login(cancelPiLogin(b.id));
      case 'logout': return json({ ok: true, ...(await piLogout(b.profile, b.provider)) });
      default: return fail(400, 'unknown action');
    }
  } catch (e) {
    return fail(e.code === 400 ? 400 : 500, e?.message || 'pi command failed');
  }
}
