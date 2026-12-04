import { json } from '@sveltejs/kit';
import { authMode, hasPassword, verifyPassword, setPassword, passwordProblem, createSession, sessionCookie, requestIsHttps, loginAllowed, noteLoginFailure, noteLoginSuccess, rateKeyOf, canChangeAuth } from '#server/auth.js';
import { fail, readJson } from '#lib/server/respond.js';

// Sets or changes the dashboard password. A first password needs nothing more than reaching the
// API (which the guard already controls); replacing one needs the current password or the
// signed-in owner. Changing it signs every browser out, except the one asking, which gets a fresh
// session so it is not locked out of the page it is on.
export async function POST(event) {
  const body = await readJson(event.request);
  if (!body || typeof body !== 'object') return fail(400, 'invalid request');
  const problem = passwordProblem(body.password);
  if (problem) return fail(400, problem);
  const p = event.locals.principal;
  const ip = rateKeyOf(event);
  // A first password makes its setter the owner: with auth on, only someone who may change
  // authentication may set it (a drive token or an agent's internal token may not).
  if (!hasPassword() && !canChangeAuth({ mode: authMode(), principal: p, event })) {
    return fail(403, 'only the owner can set the first password while authentication is on');
  }
  if (hasPassword() && p?.kind !== 'user') {
    const gate = loginAllowed(ip);
    if (!gate.allowed) return json({ ok: false, error: 'too many failed attempts, try again later' }, { status: 429, headers: { 'Retry-After': String(gate.retryAfter) } });
    if (!(await verifyPassword(body.current))) {
      noteLoginFailure(ip);
      return fail(403, 'the current password is wrong');
    }
    noteLoginSuccess(ip);
  }
  try {
    await setPassword(body.password);
  } catch (e) {
    return fail(500, e.message || String(e));
  }
  const headers = { 'Cache-Control': 'no-store' };
  if (p?.via === 'cookie') {
    const s = createSession({ ua: event.request.headers.get('user-agent') || '' });
    headers['Set-Cookie'] = sessionCookie(s.id, s.maxAge, requestIsHttps(event));
  }
  return json({ ok: true, auth: authMode(), hasPassword: true }, { headers });
}
