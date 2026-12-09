import { json } from '@sveltejs/kit';
import { destroySession, clearSessionCookie, readCookie, requestIsHttps, SESSION_COOKIE } from '#server/auth.js';

// Signs this browser out: its session is dropped server-side and the cookie cleared.
export function POST(event) {
  destroySession(readCookie(event.request.headers.get('cookie'), SESSION_COOKIE));
  return json({ ok: true }, { headers: { 'Set-Cookie': clearSessionCookie(requestIsHttps(event)), 'Cache-Control': 'no-store' } });
}
