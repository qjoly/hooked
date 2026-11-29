/*
 * /api/node/upstream/<path>: this node's agent tools (modules/node/tools.cjs) reaching the fleet
 * through the hub. The request is forwarded to `{hubUrl}/api/hub/<path>` with this node's token
 * (hub.json), which never leaves this server: a session only holds this hooked's internal token.
 *
 *   /api/node/upstream/nodes                       → GET {hub}/api/hub/nodes (list_machines)
 *   /api/node/upstream/cross/<machine>/api/<path>  → {hub}/api/hub/cross/<machine>/api/<path>
 *
 * Nothing else is forwarded. The hub decides the rest: the owner's cross-node grant for this node,
 * its own multiMachineDrive, then the target machine's rules. The route only exists while this
 * node's multiMachineDrive flag is on (api.js: gatedFlag), and answers 503 while the node has no hub.
 */
import { fail } from '#lib/server/respond.js';
import { relayResponse } from '#server/remoteRoute.js';

const CROSS_RE = /^cross\/[a-z0-9][a-z0-9._-]{0,62}\/api(\/.*)?$/;
const SESSION_RE = /^[A-Za-z0-9._:-]{1,100}$/;
const PASS_HEADERS = ['accept', 'content-type', 'if-none-match', 'last-event-id'];

// Is `rest` (the part after /api/node/upstream/) one of the forwarded paths, for this method?
export function upstreamPathOk(rest, method = 'GET') {
  const p = String(rest || '');
  if (!p || p.includes('//') || p.includes('\\') || /[\0-\x1f\x7f]/.test(p)) return false;
  if (p.split('/').some((seg) => seg === '..' || seg === '.')) return false;
  if (p === 'nodes') return method === 'GET' || method === 'HEAD';
  return CROSS_RE.test(p);
}

/**
 * The handler, dependencies injected: `config()` → { hubUrl, token, nodeId } | null (the tunnel's
 * hub.json), `fetchImpl`, `sessionIdForKey(launchKey)` (server/agent.js).
 */
export async function upstreamRequest(event, { config, fetchImpl = fetch, sessionIdForKey = () => null }) {
  // Only this machine's own callers (its sessions' tools, its owner) go upstream. A request that came
  // FROM the hub (direct mode's 'hub' principal, or a tunnelled request, marked x-hooked-via: hub by the
  // tunnel client) must not bounce back out under this node's name and grants. filter.js already
  // refuses /api/node from the hub; this is the second lock.
  const kind = event.locals?.principal?.kind;
  if (kind === 'node' || kind === 'hub') return fail(403, 'machine credentials do not open this route');
  if ((event.request.headers.get('x-hooked-via') || '').toLowerCase() === 'hub') return fail(403, 'a request relayed from the hub cannot go back upstream');
  const req = event.request;
  const method = req.method.toUpperCase();
  const rest = String(event.params?.path || '');
  if (!upstreamPathOk(rest, method)) return fail(404, 'not forwarded to the hub: only nodes and cross/<machine>/api/…');
  const c = config();
  if (!c || !c.hubUrl || !c.token) return fail(503, 'this machine is not connected to a hub (hub.json)');

  const headers = { authorization: `Bearer ${c.token}`, 'x-hooked-node': c.nodeId };
  for (const k of PASS_HEADERS) {
    const v = req.headers.get(k);
    if (v) headers[k] = v;
  }
  const key = req.headers.get('x-hooked-caller-key');
  const sid = key ? sessionIdForKey(key) : null;
  if (sid && SESSION_RE.test(sid)) headers['x-hooked-caller'] = sid;

  const read = method === 'GET' || method === 'HEAD';
  let res;
  try {
    res = await fetchImpl(`${c.hubUrl}/api/hub/${rest}${event.url.search}`, {
      method,
      headers,
      body: read ? undefined : Buffer.from(await req.arrayBuffer()),
      signal: req.signal,
      redirect: 'manual',
    });
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    return fail(502, `cannot reach the hub: ${e?.cause?.code || e?.message || e}`);
  }
  return relayResponse(res);
}
