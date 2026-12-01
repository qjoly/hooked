/*
 * Where an /api request goes on a hub (multi-machine): here, or to the machine that owns the session
 * it names (server/sessionSources.js). The same rules as the desktop app's remote instances
 * (desktop/src/remote.rs: `route`), so the web dashboard, the desktop app and the phones agree:
 *
 *   - a request names a session through a query key or a JSON body key among ID_KEYS (`resumeId`
 *     is the launch payload's: resuming a remote session happens over there; a new session is
 *     launched on a machine through /n/<node>/api/launch, src/routes/n), or the body key `suggest`
 *     (POST /api/tags { suggest: id });
 *   - a bulk body (`ids`: an array of ids) goes to the one machine that owns all of the sessions it
 *     names; sessions of several machines (or of a machine and this hub) are refused (400). An `ids`
 *     array that names no remote session (review thread ids…) does not route anything;
 *   - a group is stored by the machine that owns its sessions: `id` and `target` must be on one;
 *   - what opens a window on a machine (an editor, Ghostty) is refused for a remote session, a read
 *     of it stays local;
 *   - V1 is read-only: a write to a remote session is refused unless `multiMachineDrive` is on. Its
 *     shells (`/api/terminal*`) follow the V1 rule of machine-bound paths (read local, write
 *     refused) until then; with the flag on they are forwarded, and the node decides
 *     (hub.json `allow.terminal` / `allow.runCommand`, extensions/node/server/filter.js).
 *
 * Pure: the owner map is consulted through `ownerOf`. The caller (src/hooks.server.js) only asks
 * once a session source is registered, so a hooked without nodes never gets here.
 */
import { createHash } from 'node:crypto';
import { DROP_RESPONSE_HEADERS, hardenRelayedHeaders } from './relayPolicy.js';

const ID_KEYS = ['id', 'session', 'sessionId', 'resumeId'];
// Body-only keys that name a session on some routes (never read from the query).
const BODY_ID_KEYS = ['suggest'];
// Bulk bodies: an array of session ids.
const ARRAY_KEYS = ['ids'];
// Opens a window on the machine that serves it: never for another machine's session.
const MACHINE_BOUND = ['/api/open-editor', '/api/open-ghostty'];
// A shell on the session's machine: machine-bound in V1, forwarded once driving is on.
const DRIVE_FORWARDED = ['/api/terminal', '/api/run-command'];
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
 * `principal`: the authenticated caller; `viaHub`: the request came from this machine's own hub (a
 * tunnelled request, marked `x-hooked-via: hub` by the node's tunnel client). Neither a machine nor
 * this machine's hub is ever routed onwards: a hub that is also a node of another hub must not let
 * the hub above drive its own machines with its trust.
 */
function remoteRouteDecision({ method = 'GET', pathname = '/', query = null, body = null, ownerOf, labelOf = (n) => n, drive = false, principal = null, viaHub = false }) {
  const LOCAL = { action: 'local' };
  if (!routable(pathname) || typeof ownerOf !== 'function') return LOCAL;
  if (viaHub || (principal && (principal.kind === 'node' || principal.kind === 'hub'))) return LOCAL;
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
    for (const k of [...ID_KEYS, ...BODY_ID_KEYS]) {
      node = owner(str(b[k]));
      if (node) break;
    }
  }
  // A bulk body: every id it names on one machine, or none remote at all.
  if (b) {
    for (const k of ARRAY_KEYS) {
      if (!Array.isArray(b[k])) continue;
      const owners = new Set(b[k].filter((x) => str(x)).map((x) => owner(x)));
      if (!owners.size || (owners.size === 1 && owners.has(null))) continue;
      if (owners.size > 1 || (node && !owners.has(node))) {
        return { action: 'refuse', status: 400, error: 'Sessions of different machines cannot be changed in one request' };
      }
      node = [...owners][0];
    }
  }
  if (!node) return LOCAL;

  const read = READ_METHODS.has(String(method).toUpperCase());
  const canDrive = () => (typeof drive === 'function' ? !!drive() : !!drive);
  const label = labelOf(node) || node;
  const bound = MACHINE_BOUND.some((p) => under(pathname, p));
  const shell = DRIVE_FORWARDED.some((p) => pathname === p || under(pathname, p) || pathname.startsWith(p + '-'));
  if (bound || (shell && !canDrive())) {
    // V1: a shell of a remote session is bound to its machine like an editor window.
    if (read) return LOCAL;
    if (bound || pathname.startsWith('/api/terminal')) return { action: 'refuse', status: 403, error: `Not available for a session of machine "${label}"` };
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
// headers that described the node's connection, not this one, and unable to run anything on this
// origin (server/relayPolicy.js: hardenRelayedHeaders). Every relay to a browser goes through here.

function relayResponse(res) {
  const headers = new Headers(res.headers);
  for (const k of DROP_RESPONSE_HEADERS) headers.delete(k);
  hardenRelayedHeaders(headers);
  const empty = [101, 204, 205, 304].includes(res.status);
  return new Response(empty ? null : res.body, { status: res.status, statusText: res.statusText, headers });
}

// A refusal from the machine itself (its filter, extensions/node/server/filter.js: driving off over
// there, a route its hub.json `allow` keeps closed…) says which machine refused: the node's message
// alone ("remote driving is off on this node") would read as this hub's.
async function relayFromMachine(res, label) {
  if (res.status !== 403 || !/^application\/json\b/i.test(res.headers.get('content-type') || '')) return relayResponse(res);
  const text = await res.text().catch(() => '');
  const rebuilt = (t) => relayResponse(new Response(t, { status: res.status, statusText: res.statusText, headers: res.headers }));
  let body = null;
  try { body = JSON.parse(text); } catch (_) { body = null; }
  if (!body || typeof body !== 'object' || typeof body.error !== 'string') return rebuilt(text);
  const prefix = `Machine "${label}" refused: `;
  const error = body.error.startsWith(prefix) ? body.error : prefix + body.error;
  return rebuilt(JSON.stringify({ ...body, ok: false, error }));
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
async function routeRemoteRequest(event, { ownerOf, sourceRequest, labelOf, drive, path = null }) {
  // `path`: the decoded path the router uses (server/auth.js routedPath), so `/%61pi/…` is routed
  // like the /api/… it reaches.
  const { search, searchParams } = event.url;
  const pathname = path ?? event.url.pathname;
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
    viaHub: (req.headers.get('x-hooked-via') || '').toLowerCase() === 'hub',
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
  if (event.locals) event.locals.remoteNode = d.node;
  return relayFromMachine(res, labelOf(d.node) || d.node);
}

/*
 * Per-session maps (tags.json → `tags`, session-meta.json → `meta`) live on the machine that owns
 * the session. While driving is on, the hub answers them merged: GET /api/tags and
 * /api/session-meta, and the answer of a write to either (local or forwarded: it carries the whole
 * map of the machine that served it, which the dashboard then takes as is). Each machine's entries
 * are kept for its own sessions only (`ownerOf`); an entry this hub stores for a session it does
 * not own is stale and dropped. A machine that does not answer keeps its last known map.
 */
const MERGED_MAPS = { '/api/tags': 'tags', '/api/session-meta': 'meta' };
const MAP_TIMEOUT_MS = 3000;
// A machine's map is cached and fetched again only when it may have changed: after one of its ticks
// (`invalidateMachineMaps`, at most every MAP_MIN_MS), and in any case once it is MAP_MAX_MS old.
// A dashboard polling the hub then costs nothing on the machines while they are quiet.
const MAP_MIN_MS = 2000;
const MAP_MAX_MS = 30000;
// `${node} ${path}` → { map, at, stale, inflight }
const lastMaps = (globalThis[Symbol.for('hooked.remoteRoute.maps2')] ??= new Map());

// A machine's lists changed (its stream ticked): its maps are fetched again on the next read.
function invalidateMachineMaps(node) {
  for (const [k, e] of lastMaps) if (k.startsWith(node + ' ')) e.stale = true;
}

const mapEtag = (text) => 'W/"m' + createHash('sha1').update(text).digest('base64url').slice(0, 22) + '"';

const mergedMapKey = (pathname) => MERGED_MAPS[pathname] || null;

// The merged map: this hub's entries for its own sessions, then each machine's for its own. Pure.
function mergeMachineMaps(local, remote, ownerOf) {
  const out = {};
  for (const [id, v] of Object.entries(local || {})) if (!ownerOf(id)) out[id] = v;
  for (const [node, map] of Object.entries(remote || {})) {
    for (const [id, v] of Object.entries(map || {})) if (ownerOf(id) === node && !(id in out)) out[id] = v;
  }
  return out;
}

async function fetchMachineMap(node, pathname, key, sourceRequest) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), MAP_TIMEOUT_MS);
  try {
    const res = await sourceRequest(node, 'GET', pathname, { headers: { accept: 'application/json' }, signal: ctl.signal });
    if (!res.ok) return null;
    const map = (await res.json())?.[key];
    return map && typeof map === 'object' ? map : null;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `response` answers a request on a merged map path, served here (`origin` null) or by machine
 * `origin`. → that Response, or a new one whose map is merged across machines.
 * deps: { ownerOf, sourceRequest, nodes() → the online machines' ids, localMap(key) → this hub's map }.
 */
async function withMergedMap(pathname, response, origin, { ownerOf, sourceRequest, nodes, localMap, ifNoneMatch = null }) {
  const key = mergedMapKey(pathname);
  if (!key || response.status !== 200 || !/^application\/json\b/i.test(response.headers.get('content-type') || '')) return response;
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch (_) { body = null; }
  if (!body || typeof body !== 'object' || !body[key] || typeof body[key] !== 'object') {
    return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
  }
  const remote = {};
  const t = Date.now();
  if (origin) {
    remote[origin] = body[key];
    lastMaps.set(`${origin} ${pathname}`, { map: body[key], at: t, stale: false, inflight: null });
  }
  await Promise.all((nodes() || []).filter((n) => n !== origin).map(async (n) => {
    const k = `${n} ${pathname}`;
    let e = lastMaps.get(k);
    const due = !e || (t - e.at >= MAP_MAX_MS) || (e.stale && t - e.at >= MAP_MIN_MS);
    if (due) {
      if (!e) { e = { map: null, at: 0, stale: true, inflight: null }; lastMaps.set(k, e); }
      // One fetch per machine at a time: concurrent dashboards share it.
      e.inflight ||= fetchMachineMap(n, pathname, key, sourceRequest).then((map) => {
        if (map) { e.map = map; e.stale = false; }
        e.at = Date.now();
        return e.map;
      }).finally(() => { e.inflight = null; });
      await e.inflight;
    }
    remote[n] = e.map || {};
  }));
  let local = origin ? null : body[key];
  if (!local) {
    try { local = localMap(key) || {}; } catch (_) { local = {}; }
  }
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  const merged = JSON.stringify({ ...body, [key]: mergeMachineMaps(local, remote, ownerOf) });
  // A validator of the merged answer, so a polling dashboard gets 304s while nothing changed.
  const etag = mapEtag(merged);
  headers.set('etag', etag);
  if (ifNoneMatch && ifNoneMatch.split(',').map((x) => x.trim()).includes(etag)) {
    headers.delete('content-type');
    return new Response(null, { status: 304, headers });
  }
  return new Response(merged, { status: response.status, statusText: response.statusText, headers });
}

export {
  routeRemoteRequest, ID_KEYS, BODY_ID_KEYS, ARRAY_KEYS, MACHINE_BOUND, DRIVE_FORWARDED, routable, wantsBody, remoteRouteDecision,
  forwardRequestHeaders, relayResponse, relayFromMachine, mergedMapKey, mergeMachineMaps, withMergedMap, invalidateMachineMaps,
};
