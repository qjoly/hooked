/*
 * Where an /api request goes on a hub (multi-machine): here, or to the machine that owns the session
 * it names (server/sessionSources.js). The same rules as the desktop app's remote instances
 * (desktop/src/remote.rs: `route`), so the web dashboard, the desktop app and the phones agree:
 *
 *   - a request names a session through a query key or a JSON body key among ID_KEYS (`resumeId`
 *     is the launch payload's: resuming a remote session happens over there; a new session is
 *     always launched here);
 *   - a group is stored by the machine that owns its sessions: `id` and `target` must be on one;
 *   - what is bound to a machine (a shell, an editor) is refused for a remote session, a read of it
 *     stays local (this machine's shells for that session: an empty list);
 *   - V1 is read-only: a write to a remote session is refused unless `multiMachineDrive` is on.
 *
 * Pure: the owner map is consulted through `ownerOf`. The caller (src/hooks.server.js) only asks
 * once a session source is registered, so a hooked without nodes never gets here.
 */

const ID_KEYS = ['id', 'session', 'sessionId', 'resumeId'];
const MACHINE_BOUND = ['/api/terminal', '/api/open-editor', '/api/open-ghostty'];
// Never about another machine's session, whatever their query says: this hub's own credentials and
// machine registry, and the node module's endpoints (a node talks to its hub through them).
const NEVER_ROUTED = ['/api/auth', '/api/hub', '/api/node'];
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const under = (pathname, prefix) => pathname === prefix || pathname.startsWith(prefix + '/');
const str = (v) => (typeof v === 'string' && v ? v : null);

// Is this request one routing may concern at all? (cheap: no owner lookup, no body)
function routable(pathname) {
  return under(pathname, '/api') && !NEVER_ROUTED.some((p) => under(pathname, p));
}

// Does the request carry a body worth reading for session keys? JSON only: a multipart upload or
// a raw stream is never parsed.
function wantsBody(method, contentType) {
  return !READ_METHODS.has(String(method).toUpperCase()) && /^application\/json\b/i.test(contentType || '');
}

/**
 * → { action: 'local' }
 *   { action: 'forward', node }
 *   { action: 'refuse', status, error }
 *
 * `query`: URLSearchParams (or anything with get()); `body`: the parsed JSON body, or null;
 * `ownerOf(id)` → node id | null; `labelOf(node)` → its label; `drive`: multiMachineDrive is on (a
 * boolean, or a function only called for a write to a remote session);
 * `principal`: the authenticated caller (a node never gets routed onwards).
 */
function remoteRouteDecision({ method = 'GET', pathname = '/', query = null, body = null, ownerOf, labelOf = (n) => n, drive = false, principal = null }) {
  const LOCAL = { action: 'local' };
  if (!routable(pathname) || typeof ownerOf !== 'function') return LOCAL;
  if (principal && principal.kind === 'node') return LOCAL;
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  const owner = (id) => (id ? ownerOf(id) ?? null : null);

  // A group cannot span two machines (nor a machine and this hub).
  if (b && str(b.id) && str(b.target) && owner(b.id) !== owner(b.target)) {
    return { action: 'refuse', status: 400, error: 'Sessions of different machines cannot share a group' };
  }

  let node = null;
  for (const k of ID_KEYS) {
    node = owner(str(query?.get?.(k)));
    if (node) break;
  }
  if (!node && b) {
    for (const k of ID_KEYS) {
      node = owner(str(b[k]));
      if (node) break;
    }
  }
  if (!node) return LOCAL;

  const read = READ_METHODS.has(String(method).toUpperCase());
  const canDrive = () => (typeof drive === 'function' ? !!drive() : !!drive);
  const label = labelOf(node) || node;
  if (MACHINE_BOUND.some((p) => under(pathname, p))) {
    return read ? LOCAL : { action: 'refuse', status: 403, error: `Not available for a session of machine "${label}"` };
  }
  if (!read && !canDrive()) {
    return { action: 'refuse', status: 403, error: `Sessions of machine "${label}" are read-only until multiMachineDrive is on` };
  }
  return { action: 'forward', node };
}

// The request headers passed on to a node: content negotiation and validators only. Credentials
// (cookie, authorization) are this hub's, never the node's: the transport authenticates itself.
// No Accept-Encoding either, so the node answers plain bytes the hub compresses itself.
const FORWARD_REQUEST_HEADERS = ['accept', 'content-type', 'if-none-match', 'if-modified-since', 'last-event-id'];

function forwardRequestHeaders(headers) {
  const out = {};
  for (const k of FORWARD_REQUEST_HEADERS) {
    const v = headers?.get?.(k);
    if (v) out[k] = v;
  }
  return out;
}

// A node's answer as the browser gets it: body streamed as is, minus the hop-by-hop and framing
// headers that described the node's connection, not this one.
const DROP_RESPONSE_HEADERS = ['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding', 'set-cookie'];

function relayResponse(res) {
  const headers = new Headers(res.headers);
  for (const k of DROP_RESPONSE_HEADERS) headers.delete(k);
  const empty = [101, 204, 205, 304].includes(res.status);
  return new Response(empty ? null : res.body, { status: res.status, statusText: res.statusText, headers });
}

const jsonError = (status, error) => new Response(JSON.stringify({ ok: false, error }), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});

/**
 * The routing step of src/hooks.server.js: → a Response (forwarded or refused), or null to serve the
 * request locally. `event` is SvelteKit's ({ request, url, locals }); `deps` are the registry's
 * { ownerOf, sourceRequest, labelOf, drive }. The JSON body is read from a clone, so the local
 * handler still gets it intact.
 */
async function routeRemoteRequest(event, { ownerOf, sourceRequest, labelOf, drive }) {
  const { pathname, search, searchParams } = event.url;
  if (!routable(pathname)) return null;
  const req = event.request;
  let raw = null;
  let body = null;
  if (wantsBody(req.method, req.headers.get('content-type'))) {
    raw = await req.clone().text().catch(() => '');
    try { body = JSON.parse(raw); } catch (_) { body = null; }
  }
  const d = remoteRouteDecision({
    method: req.method, pathname, query: searchParams, body, ownerOf, labelOf, drive,
    principal: event.locals?.principal ?? null,
  });
  if (d.action === 'local') return null;
  if (d.action === 'refuse') return jsonError(d.status, d.error);
  const method = req.method.toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const res = await sourceRequest(d.node, method, pathname + search, {
    headers: forwardRequestHeaders(req.headers),
    body: hasBody ? (raw ?? Buffer.from(await req.arrayBuffer())) : undefined,
    signal: req.signal,
  });
  return relayResponse(res);
}

export { routeRemoteRequest, ID_KEYS, MACHINE_BOUND, routable, wantsBody, remoteRouteDecision, forwardRequestHeaders, relayResponse };
