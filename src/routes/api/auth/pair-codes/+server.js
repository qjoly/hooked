import { json } from '@sveltejs/kit';
import { authMode, canManageCredentials, clientAddressOf } from '#server/auth.js';
import { createPairCode, listPairCodes, cancelPairCode, pairingLink } from '#server/pairing.js';
import { fail, readJson } from '#lib/server/respond.js';

// Pairing codes (server/pairing.js), managed like device tokens: the signed-in owner, or with auth
// off a loopback caller.
const allowed = (event) => canManageCredentials({ mode: authMode(), principal: event.locals.principal, clientAddress: clientAddressOf(event) });
const denied = () => fail(403, 'pairing a device needs the signed-in owner (or, with auth off, a request from this machine)');
const NO_STORE = { 'Cache-Control': 'no-store' };

// The origin the browser used to reach us, through a reverse proxy if any.
function publicOrigin(event) {
  const h = event.request.headers;
  const first = (v) => String(v || '').split(',')[0].trim();
  const proto = first(h.get('x-forwarded-proto')) || event.url.protocol.replace(/:$/, '');
  const host = first(h.get('x-forwarded-host')) || h.get('host') || event.url.host;
  return `${proto}://${host}`;
}

export function GET(event) {
  if (!allowed(event)) return denied();
  return json({ ok: true, codes: listPairCodes() }, { headers: NO_STORE });
}

// { name?, scopes: ['read'] | ['read', 'drive'] } → { ok, id, code, name, scopes, expiresAt, link }
export async function POST(event) {
  if (!allowed(event)) return denied();
  const body = (await readJson(event.request)) || {};
  try {
    const c = createPairCode({ name: body.name, scopes: body.scopes });
    return json({ ok: true, ...c, link: pairingLink(publicOrigin(event), c.code) }, { headers: NO_STORE });
  } catch (e) {
    return fail(429, e.message || String(e));
  }
}

// ?id=<code id>
export function DELETE(event) {
  if (!allowed(event)) return denied();
  const id = event.url.searchParams.get('id');
  if (!id) return fail(400, 'id required');
  if (!cancelPairCode(id)) return fail(404, 'no such code');
  return json({ ok: true });
}
