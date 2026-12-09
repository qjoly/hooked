import { json } from '@sveltejs/kit';
import { authMode, hasPassword, verifyPassword, createSession, sessionCookie, requestIsHttps, loginAllowed, noteLoginFailure, noteLoginSuccess, rateKeyOf, originMatches } from '#server/auth.js';
import { fail, readJson } from '#lib/server/respond.js';

// Browser sign-in: password → session cookie (server/auth.js). Exempt from the guard, so it does
// its own checks: same origin when the browser says where it comes from, and a per-IP limit on
// failed attempts.
export async function POST(event) {
  const { request } = event;
  const h = request.headers;
  if (h.get('origin') && !originMatches({ origin: h.get('origin'), host: h.get('host'), forwardedHost: h.get('x-forwarded-host') })) {
    return fail(403, 'cross-origin request refused');
  }
  if (!hasPassword()) return fail(409, 'no password is set');
  const ip = rateKeyOf(event);
  const gate = loginAllowed(ip);
  if (!gate.allowed) {
    return json({ ok: false, error: 'too many failed attempts, try again later' }, { status: 429, headers: { 'Retry-After': String(gate.retryAfter) } });
  }
  const body = await readJson(request);
  if (!(await verifyPassword(body?.password))) {
    noteLoginFailure(ip);
    return fail(401, 'wrong password');
  }
  noteLoginSuccess(ip);
  const s = createSession({ ua: h.get('user-agent') || '' });
  return json({ ok: true, auth: authMode() }, {
    headers: { 'Set-Cookie': sessionCookie(s.id, s.maxAge, requestIsHttps(event)), 'Cache-Control': 'no-store' },
  });
}
