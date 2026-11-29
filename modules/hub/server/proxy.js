/*
 * /n/<node>/api/<path> (src/routes/n/[node]/api/[...path]/+server.js): a call to one machine's own
 * API, for what names no session (that machine's projects, its providers…). Requests naming a
 * session need none of this: src/hooks.server.js routes them to their machine by itself.
 *
 * Reads are forwarded; writes are refused until the multiMachineDrive flag is on (V1 is read-only),
 * then forwarded too (launching on a machine: POST /n/<node>/api/launch), and the machine decides
 * (its own multiMachineDrive flag, its hub.json `allow`: modules/node/server/filter.js). What opens
 * a window or a dialog on that machine (an editor, Ghostty, the folder picker) is never forwarded.
 * 404 while the hub module or its multiMachine flag is off (gated). The auth guard treats the path
 * as the API it proxies (src/hooks.server.js: guardPath), and a node never goes through its hub.
 */
import { gated } from '#lib/server/modules.js';
import { fail } from '#lib/server/respond.js';
import { flagOn } from '#lib/featureFlags.js';
import { readSettings } from '#server/settings.js';
import { sourceRequest, listSessionSources } from '#server/sessionSources.js';
import { MACHINE_PRIVATE_PATH } from '#server/relayPolicy.js';
import { forwardRequestHeaders, relayFromMachine } from '#server/remoteRoute.js';

// Another machine's credentials and its link to the fleet: server/relayPolicy.js.
const REFUSED = MACHINE_PRIVATE_PATH;
// Except a machine's own identity (GET node/info: id, label, version), read-only and harmless.
const READABLE = /^node\/info$/;
// Bound to the machine that serves them: a window or a native dialog would open over there.
const MACHINE_BOUND = /^(open-editor|open-ghostty|pick-folder)(\/|$)/;

async function proxy(event) {
  const { node, path = '' } = event.params;
  const req = event.request;
  const method = req.method.toUpperCase();
  const read = method === 'GET' || method === 'HEAD';
  if (event.locals?.principal?.kind === 'node') return fail(403, 'a machine cannot go through its hub');
  const allowed = read && READABLE.test(path);
  if (path.split('/').some((seg) => seg === '..' || seg === '.') || (REFUSED.test(path) && !allowed)) return fail(403, 'not available through the hub');
  const source = listSessionSources().find((s) => s.id === node);
  if (!source) return fail(404, `unknown machine ${node}`);
  if (!read && !flagOn(readSettings(), 'multiMachineDrive')) {
    return fail(403, `machine ${node} is read-only until multiMachineDrive is on`);
  }
  if (MACHINE_BOUND.test(path)) return fail(403, `not available on machine "${source.label || node}" from the hub`);
  const res = await sourceRequest(node, method, `/api/${path}${event.url.search}`, {
    headers: forwardRequestHeaders(req.headers),
    body: read ? undefined : Buffer.from(await req.arrayBuffer()),
    signal: req.signal,
  });
  return relayFromMachine(res, source.label || node);
}

const handler = gated('hub', proxy);
export { proxy as proxyRequest };
export { handler as GET, handler as HEAD, handler as POST, handler as PUT, handler as PATCH, handler as DELETE };
