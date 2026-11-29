/*
 * /api/hub/cross/<machine>/api/<path>: a call to one machine's own API for an agent tool, either
 * this hub's own (modules/hub/tools.cjs) or a node's (modules/node/server/upstream.js, with the
 * node's token). Every call lands in the journal (journal.js).
 *
 * Why not /n/<machine>/api/…: that proxy (proxy.js) refuses node principals by design (a machine
 * never goes through its hub for the dashboard), and the journal must see the calls. This route
 * lives under /api/hub, which the remote routing never touches (server/remoteRoute.js NEVER_ROUTED).
 *
 * Rules:
 *   - the route only exists while the multiMachineDrive flag is on (api.js: gatedFlag);
 *   - a node principal needs the owner's cross-node grant (nodes.json `crossNode`; the verifier
 *     then gives it the 'cross-node' scope, and guardDecision lets it through). A node token without
 *     the grant is refused here too, so the rule holds with auth off;
 *   - the target is a machine of the registry; its credentials and machine registry are not
 *     reachable (`/api/auth`, `/api/hub`, `/api/node`), like through /n/;
 *   - the target applies its own rules on top (modules/node/server/filter.js: its multiMachineDrive
 *     for writes, `allow.launch` for /api/launch…).
 */
import { fail } from '#lib/server/respond.js';
import { MACHINE_PRIVATE_PATH } from '#server/relayPolicy.js';
import { forwardRequestHeaders, relayResponse } from '#server/remoteRoute.js';

// Another machine's credentials and its link to the fleet: server/relayPolicy.js.
const REFUSED = MACHINE_PRIVATE_PATH;
const SESSION_RE = /^[A-Za-z0-9._:-]{1,100}$/;

const nodeToken = (request) => /^Bearer\s+hkn_/i.test(request.headers.get('authorization') || '');

// The caller as the journal names it: '<machine>/<session>'. A node's machine is its principal (the
// token), the session the one its hooked resolved (X-Hooked-Caller); this hub's own tools send their
// launch key (X-Hooked-Caller-Key), resolved here and never stored.
function callerOf(event, principal, sessionIdForKey) {
  const h = event.request.headers;
  if (principal?.kind === 'node') {
    const s = h.get('x-hooked-caller') || '';
    return `${principal.id}/${SESSION_RE.test(s) ? s : '-'}`;
  }
  const key = h.get('x-hooked-caller-key');
  const sid = key ? sessionIdForKey(key) : null;
  return `hub/${sid && SESSION_RE.test(sid) ? sid : '-'}`;
}

/**
 * The handler, dependencies injected: `transportFor(id)` (nodes.js), `record(entry)` (journal.js),
 * `sessionIdForKey(launchKey)` (server/agent.js).
 */
export async function crossRequest(event, { transportFor, record, sessionIdForKey = () => null }) {
  const principal = event.locals?.principal || null;
  const req = event.request;
  if (principal?.kind === 'node' ? !principal.scopes?.includes('cross-node') : nodeToken(req)) {
    return fail(403, 'this machine may not reach the other machines: the hub owner grants it on the Machines page (cross-node)');
  }
  const machine = String(event.params?.machine || '');
  const raw = String(event.params?.path || '');
  if (raw !== 'api' && !raw.startsWith('api/')) return fail(404, 'only a machine\'s /api is reachable');
  const rest = raw.slice(4);
  if (rest.split('/').some((seg) => seg === '..' || seg === '.') || REFUSED.test(rest)) return fail(403, 'not available through the hub');
  const transport = transportFor(machine);
  if (!transport) return fail(404, `unknown machine ${machine}`);

  const method = req.method.toUpperCase();
  const read = method === 'GET' || method === 'HEAD';
  const apiPath = `/api/${rest}`.replace(/\/$/, '') || '/api';
  const caller = callerOf(event, principal, sessionIdForKey);
  let res;
  try {
    res = await transport.request(method, apiPath + event.url.search, {
      headers: forwardRequestHeaders(req.headers),
      body: read ? undefined : Buffer.from(await req.arrayBuffer()),
      signal: req.signal,
    });
  } catch (e) {
    record({ caller, machine, method, path: apiPath, status: 502 });
    if (e?.name === 'AbortError') throw e;
    return fail(502, `machine ${machine} unreachable: ${e?.message || e}`);
  }
  record({ caller, machine, method, path: apiPath, status: res.status });
  return relayResponse(res);
}
