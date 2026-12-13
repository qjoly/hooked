/*
 * Session sources: where sessions that do not run on this machine come from. The hub module
 * registers one source per connected node (whatever the transport, tunnel or direct); the core only
 * knows this registry, never a module.
 *
 * A source is `{ label, list(), status(), request(method, path, { headers, body, signal }) }`:
 *   - list()    → the node's sessions, already stamped as the node's /api/sessions sends them;
 *   - status()  → 'online' | 'offline' | 'incompatible';
 *   - request() → Promise<Response>, an HTTP request to the node's own API (`path` is the node's).
 *
 * GET /api/sessions appends `remoteSessions()` to the local list (`mergeRemoteSessions`), each
 * session carrying `node` (the source id) and `nodeLabel`. A local session wins over a remote one
 * with the same id. With no source registered the local list is returned as is (same array).
 *
 * `ownerOf(id)` keeps a session's last known source while that source is offline, so a request for
 * it fails with "machine unreachable" instead of a misleading "session not found" from the local
 * service (same rule as the desktop app's remote instances, desktop/src/remote.rs). The owner map
 * is refreshed from an online source's list, and forgotten when the source is unregistered.
 *
 * Pinned on globalThis like the other registries: Vite re-executes this file after a change in
 * `npm run live`, and the sources the hub registered must still be known.
 */

const REG = (globalThis[Symbol.for('hooked.sessionSources')] ??= {
  sources: new Map(), // id → source
  owner: new Map(),   // session id → source id
  localIds: null,     // ids of this hooked's own sessions, from the last merge (null: never listed)
  listeners: new Set(), // notifySourceTick subscribers (src/lib/server/live.js)
});

const STATUSES = new Set(['online', 'offline', 'incompatible']);

function registerSessionSource(id, source) {
  if (!id || typeof id !== 'string') throw new Error('a session source needs an id');
  if (!source || typeof source.list !== 'function' || typeof source.status !== 'function' || typeof source.request !== 'function') {
    throw new Error(`session source ${id}: list(), status() and request() are required`);
  }
  // A re-registration (reconnect) keeps the owners known so far: the next online list refreshes them.
  REG.sources.set(id, source);
}

function unregisterSessionSource(id) {
  REG.sources.delete(id);
  for (const [sid, owner] of REG.owner) if (owner === id) REG.owner.delete(sid);
}

function sourceStatus(id) {
  const src = REG.sources.get(id);
  if (!src) return 'offline';
  try {
    const st = src.status();
    return STATUSES.has(st) ? st : 'offline';
  } catch (_) { return 'offline'; }
}

function sourceLabel(id) {
  return REG.sources.get(id)?.label || id;
}

// The registered sources: [{ id, label, status }].
function listSessionSources() {
  return [...REG.sources.keys()].map((id) => ({ id, label: sourceLabel(id), status: sourceStatus(id) }));
}

function hasSessionSources() {
  return REG.sources.size > 0;
}

// One source's sessions, stamped with `node` / `nodeLabel`. An incompatible node lists nothing (its
// payload cannot be trusted); an offline one lists what its source still returns (its own cache,
// if it keeps one). An online list refreshes the owner map for that source.
function sourceSessions(id) {
  const src = REG.sources.get(id);
  const status = sourceStatus(id);
  if (!src || status === 'incompatible') return [];
  let list;
  try { list = src.list(); } catch (_) { list = []; }
  if (!Array.isArray(list)) list = [];
  const label = sourceLabel(id);
  let out = list.filter((s) => s && typeof s.id === 'string').map((s) => ({ ...s, node: id, nodeLabel: label }));
  // An id another online machine already owns stays with it (first claim wins): a machine
  // announcing the ids of another's sessions (a bug, or a hostile machine such as a workspace on an
  // untrusted repo) must not get their replies and reads routed to it, nor show twice in the list.
  const takenElsewhere = (sid) => {
    const cur = REG.owner.get(sid);
    return cur != null && cur !== id && REG.sources.has(cur) && sourceStatus(cur) === 'online';
  };
  out = out.filter((s) => !takenElsewhere(s.id));
  if (status === 'online') {
    for (const [sid, owner] of REG.owner) if (owner === id) REG.owner.delete(sid);
    // A remote session never takes over a local one either: a machine announcing the id of a session
    // that runs here must not have that session's requests routed to it.
    for (const s of out) if (!REG.localIds?.has(s.id)) REG.owner.set(s.id, id);
  }
  return out;
}

// Every source's sessions, in registration order.
function remoteSessions() {
  const out = [];
  for (const id of REG.sources.keys()) out.push(...sourceSessions(id));
  return out;
}

// The local list followed by the remote sessions whose id is not local. No source: `local` itself.
function mergeRemoteSessions(local) {
  const known = new Set(local.map((s) => s.id));
  REG.localIds = known;
  if (!REG.sources.size) return local;
  for (const sid of known) REG.owner.delete(sid);
  return [...local, ...remoteSessions().filter((s) => !known.has(s.id))];
}

// The source a session belongs to (its last known one, even while offline), or null for a local or
// unknown session.
// A local id is never remote. An id not seen yet (a request right after a restart, before any list
// was built) is looked up in the sources' current lists, so routing does not depend on a dashboard
// having fetched /api/sessions first.
function ownerOf(sessionId) {
  if (!sessionId || REG.localIds?.has(sessionId)) return null;
  if (!REG.owner.has(sessionId) && REG.sources.size) remoteSessions();
  return REG.owner.get(sessionId) ?? null;
}

// Whether the local ids are known (a merge ran since boot). The router primes them once otherwise.
const localIdsKnown = () => REG.localIds !== null;

const unreachable = (status, error) => new Response(JSON.stringify({ ok: false, error }), {
  status, headers: { 'Content-Type': 'application/json' },
});

// A request to a source's API. Never throws: a missing, offline or incompatible source, or a failed
// transport, answers 502 with a message naming the machine (504 on a timeout/abort).
async function sourceRequest(id, method, path, opts = {}) {
  const src = REG.sources.get(id);
  if (!src) return unreachable(502, `machine ${id} is not connected`);
  const status = sourceStatus(id);
  const label = sourceLabel(id);
  if (status === 'offline') return unreachable(502, `machine ${label} is unreachable`);
  if (status === 'incompatible') return unreachable(502, `machine ${label} runs an incompatible hooked version`);
  try {
    return await src.request(method, path, opts);
  } catch (e) {
    if (e && e.name === 'AbortError') return unreachable(504, `machine ${label} did not answer`);
    return unreachable(502, `machine ${label} is unreachable: ${e?.message || e}`);
  }
}

// ─── What lives next to the sessions: meta (groups, folder, archive), tags, folders ───────────────
//
// These three are stored per machine, keyed by session id (folders by an id of their own), and the
// clients read them from the hub the way they read the session list. Without a merge a remote
// session shows up flat: no group, no folder, no tags, whatever it has on its machine. The clients
// do not merge them themselves for a machine reached through a hub (desktop/src/remote.rs), so the
// hub does. Local wins on an id, as for the sessions; a source that is offline, slow or failing
// contributes nothing and never holds the answer up.

const MAPS_TIMEOUT_MS = 4000;

// One key of a source's GET answer, or null.
async function sourceJson(id, path, key) {
  if (sourceStatus(id) !== 'online') return null;
  try {
    const res = await sourceRequest(id, 'GET', path, { signal: AbortSignal.timeout(MAPS_TIMEOUT_MS) });
    if (!res.ok) return null;
    const body = await res.json();
    return body && typeof body === 'object' ? body[key] ?? null : null;
  } catch (_) { return null; }
}

// For every online source: { id, ids } (its own sessions), then `fn` on them; the non-null results.
async function perSource(fn) {
  const ids = [...REG.sources.keys()].filter((id) => sourceStatus(id) === 'online');
  const out = await Promise.all(ids.map(async (id) => {
    const own = new Set(sourceSessions(id).map((s) => s.id));
    return own.size ? fn(id, own) : null;
  }));
  return out.filter(Boolean);
}

const plain = (v) => v && typeof v === 'object' && !Array.isArray(v);

// Merges `{ [sessionId]: value }` maps. A machine's map also holds what it kept for itself (sessions
// no longer listed, sessions of another machine): only the entries of the sessions it lists count.
async function mergeRemoteMap(local, path, key) {
  if (!REG.sources.size) return local;
  const maps = await perSource(async (id, own) => {
    const m = await sourceJson(id, path, key);
    return plain(m) ? Object.entries(m).filter(([sid]) => own.has(sid)) : null;
  });
  const out = { ...local };
  for (const entries of maps) for (const [sid, v] of entries) if (!(sid in out)) out[sid] = v;
  return out;
}

const mergeRemoteMeta = (local) => mergeRemoteMap(local, '/api/session-meta', 'meta');
const mergeRemoteTags = (local) => mergeRemoteMap(local, '/api/tags', 'tags');

// The sidebar folders: the local ones, then each machine's that hold one of its sessions (an empty
// folder over there stays over there). Ids are UUIDs, so two machines' folders never collide; two
// of the same name stay two folders, as the sessions in them are filed by id.
async function mergeRemoteFolders(local) {
  if (!REG.sources.size) return local;
  const known = new Set(local.map((f) => f.id));
  const lists = await perSource(async (id, own) => {
    const [folders, meta] = await Promise.all([sourceJson(id, '/api/folders', 'folders'), sourceJson(id, '/api/session-meta', 'meta')]);
    if (!Array.isArray(folders) || !plain(meta)) return null;
    const used = new Set(Object.entries(meta).filter(([sid]) => own.has(sid)).map(([, m]) => m?.folder).filter(Boolean));
    return folders.filter((f) => f && typeof f.id === 'string' && typeof f.name === 'string' && used.has(f.id));
  });
  const out = [...local];
  for (const list of lists) for (const f of list) if (!known.has(f.id)) { known.add(f.id); out.push({ id: f.id, name: f.name }); }
  return out;
}

// A source's sessions changed: the open dashboards refetch the list. Subscribers get the source id;
// src/lib/server/live.js turns it into an unnamed SSE message `data: {"node":"<id>"}`, which every
// existing client (web, desktop, Android) takes as a plain tick.
function notifySourceTick(id) {
  for (const fn of REG.listeners) {
    try { fn(id); } catch (_) { /* a listener never breaks the others */ }
  }
}

// Subscribes to notifySourceTick; returns the unsubscribe function.
function onSourceTick(fn) {
  REG.listeners.add(fn);
  return () => REG.listeners.delete(fn);
}

export {
  registerSessionSource, unregisterSessionSource, listSessionSources, hasSessionSources, sourceStatus,
  remoteSessions, mergeRemoteSessions, mergeRemoteMeta, mergeRemoteTags, mergeRemoteFolders, ownerOf, localIdsKnown, sourceRequest, notifySourceTick, onSourceTick,
};
