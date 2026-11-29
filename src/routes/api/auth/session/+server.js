import { json } from '@sveltejs/kit';
import { authMode, hasPassword, canManageCredentials, clientAddressOf } from '#server/auth.js';

// Who am I, and how is the API protected. Behind the guard like the rest of /api/* once auth is on.
export function GET(event) {
  const mode = authMode();
  const p = event.locals.principal || null;
  return json({
    ok: true,
    auth: mode,
    hasPassword: hasPassword(),
    principal: p ? { kind: p.kind, id: p.id, name: p.name || null, scopes: p.scopes, via: p.via || null } : null,
    canManage: canManageCredentials({ mode, principal: p, clientAddress: clientAddressOf(event) }),
  }, { headers: { 'Cache-Control': 'no-store' } });
}
