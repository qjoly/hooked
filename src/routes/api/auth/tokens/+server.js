import { json } from '@sveltejs/kit';
import { authMode, canManageCredentials, clientAddressOf, createDeviceToken, listDeviceTokens, revokeDeviceToken } from '#server/auth.js';
import { fail, readJson } from '#lib/server/respond.js';

// Device tokens (bearer credentials for apps, scripts, other machines). Managed by the signed-in
// owner; with auth off, from loopback only, so they can be prepared before auth is switched on.
const allowed = (event) => canManageCredentials({ mode: authMode(), principal: event.locals.principal, clientAddress: clientAddressOf(event) });
const denied = () => fail(403, 'managing tokens needs the signed-in owner (or, with auth off, a request from this machine)');

export function GET(event) {
  if (!allowed(event)) return denied();
  return json({ ok: true, tokens: listDeviceTokens() }, { headers: { 'Cache-Control': 'no-store' } });
}

// { name, scopes: ['read'] | ['read', 'drive'] } → { ok, token (clear, shown once), ...record }
export async function POST(event) {
  if (!allowed(event)) return denied();
  const body = await readJson(event.request);
  if (!body || typeof body !== 'object') return fail(400, 'invalid request');
  try {
    const created = createDeviceToken({ name: body.name, scopes: body.scopes });
    return json({ ok: true, ...created }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    return fail(400, e.message || String(e));
  }
}

// ?id=<token id> (or { id } in the body)
export async function DELETE(event) {
  if (!allowed(event)) return denied();
  const id = event.url.searchParams.get('id') || (await readJson(event.request))?.id;
  if (!id) return fail(400, 'id required');
  if (!revokeDeviceToken(String(id))) return fail(404, 'no such token');
  return json({ ok: true });
}
