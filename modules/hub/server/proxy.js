/*
 * /n/<node>/api/<path> (src/routes/n/[node]/api/[...path]/+server.js): a call to one machine's own
 * API, for what names no session (that machine's projects, its providers…). Requests naming a
 * session need none of this: src/hooks.server.js routes them to their machine by itself.
 *
 * Reads are forwarded; writes are refused until the multiMachineDrive flag is on (V1 is read-only).
 * 404 while the hub module or its multiMachine flag is off (gated). The auth guard treats the path
 * as the API it proxies (src/hooks.server.js: guardPath), and a node never goes through its hub.
 */
import { gated } from '#lib/server/modules.js';
import { fail } from '#lib/server/respond.js';
import { flagOn } from '#lib/featureFlags.js';
import { readSettings } from '#server/settings.js';
import { sourceRequest, listSessionSources } from '#server/sessionSources.js';
import { forwardRequestHeaders, relayResponse } from '#server/remoteRoute.js';

// Another machine's credentials and its own machine registry are not reachable through a hub.
const REFUSED = /^(auth|hub|node)(\/|$)/;

async function proxy(event) {
  const { node, path = '' } = event.params;
  const req = event.request;
  const method = req.method.toUpperCase();
  if (event.locals?.principal?.kind === 'node') return fail(403, 'a machine cannot go through its hub');
  if (path.split('/').some((seg) => seg === '..' || seg === '.') || REFUSED.test(path)) return fail(403, 'not available through the hub');
  if (!listSessionSources().some((s) => s.id === node)) return fail(404, `unknown machine ${node}`);
  const read = method === 'GET' || method === 'HEAD';
  if (!read && !flagOn(readSettings(), 'multiMachineDrive')) {
    return fail(403, `machine ${node} is read-only until multiMachineDrive is on`);
  }
  const res = await sourceRequest(node, method, `/api/${path}${event.url.search}`, {
    headers: forwardRequestHeaders(req.headers),
    body: read ? undefined : Buffer.from(await req.arrayBuffer()),
    signal: req.signal,
  });
  return relayResponse(res);
}

const handler = gated('hub', proxy);
export { proxy as proxyRequest };
export { handler as GET, handler as HEAD, handler as POST, handler as PUT, handler as PATCH, handler as DELETE };
