/*
 * The hub's nodes: the registry (nodes.json), their credentials, their state, and a transport per
 * node (transport.js). This is the contract the rest of the hub codes against:
 *
 *   startNodes() / stopNodes()   load the registry, register the auth verifier ('hub-nodes'), watch
 *                                for offline nodes / undo all of it (channels closed, pending
 *                                requests answered 502)
 *   listNodes()                  [{ id, label, mode, status, lastSeen, version }]
 *   transportFor(id)             { mode, request(method, path, { headers, body, signal }), status() } | null
 *   onNodesChange(fn)            → unsubscribe; a node connected, disconnected, or the registry changed
 *   addNode({ id, label })       → { id, label, mode, token }: the clear token, returned ONCE
 *   addNode({ id, label, mode: 'direct', url, hubToken })   a direct node (same return)
 *   addNode({ id, label, owner: 'che' })   a node another module manages (extensions/hub (Che): a Che
 *                                workspace); listNodes reports `owner`, and only that module removes it
 *   revokeNode(id)               removes the node and closes its channel
 *   validNodeId(id)              the registry's id rule (enrolment validates with it)
 *
 * nodes.json (HOOKED_DIR, mode 0600) is an array:
 *   { id, label, mode: 'tunnel', tokenHash, createdAt }   the node connects to us (sha256 of its token)
 *   { id, label, mode: 'direct', url, token, tokenHash, createdAt }
 *        we call the node at `url` with `token` (the hub→node token the node chose at enrolment, kept
 *        in clear: we present it); `tokenHash` is the node's own token to us (leave), as for tunnel
 *        nodes. Optional mode; tunnel stays the default.
 *
 * Pinned on globalThis like the other registries: Vite re-executes this file after a change in
 * `npm run live`, and the open channels must survive it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { core, flag } from './core.js';
import { createTunnelHub } from './tunnelHub.js';
import { tunnelTransport, directTransport, probeDirect } from './transport.js';

// In hooked's data dir, where `hub-join` and earlier versions put it.
const nodesFile = () => path.join(core().hookedDir, 'nodes.json');
const VERIFIER = 'hub-nodes';
// A node without a channel for this long is offline (it gets this long to reconnect unnoticed).
const OFFLINE_AFTER_MS = 45_000;
const OFFLINE_CHECK_MS = 5_000;
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const MAX_NODES = 100;
// Direct nodes: health poll of GET /api/node/info.
const DIRECT_POLL_MS = 15_000;

const G = (globalThis[Symbol.for('hooked.hub.nodes')] ??= {
  started: false,
  cache: null,          // { mtimeMs, list } — nodes.json, reloaded when its mtime changes
  hub: null,            // the tunnel hub (tunnelHub.js), one per start
  lastChannel: new Map(), // id → ms of the last time a channel was open (connect or drop)
  lastSeen: new Map(),  // id → ms of the last contact
  versions: new Map(),  // id → hooked version the node announced
  incompatible: new Set(), // ids whose last connection spoke another protocol
  listeners: new Set(),
  timer: null,
  snapshot: '',         // last statuses, to fire onNodesChange on a transition
});
// Direct mode state (added after the fact: a pinned object from before must get it too).
G.direct ??= new Map();  // id → { status, error, at } — last health poll of a direct node
G.directTimer ??= null;

const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
const isTunnelPath = (p) => p === '/api/hub/tunnel' || String(p || '').startsWith('/api/hub/tunnel/');

// ─── nodes.json ────────────────────────────────────────────────────────────────────────────

function normalizeEntry(e) {
  if (!e || typeof e !== 'object' || typeof e.id !== 'string' || !ID_RE.test(e.id)) return null;
  const label = typeof e.label === 'string' && e.label.trim() ? e.label.trim().slice(0, 80) : e.id;
  if (e.mode === 'direct') {
    if (typeof e.url !== 'string' || typeof e.token !== 'string') return null;
    const out = { id: e.id, label, mode: 'direct', url: e.url, token: e.token };
    // The node's own token to us (leave); optional for a hand-written entry.
    if (typeof e.tokenHash === 'string' && /^[0-9a-f]{64}$/.test(e.tokenHash)) { out.tokenHash = e.tokenHash; out.createdAt = Number(e.createdAt) || 0; Object.assign(out, crossNodeField(e)); }
    return { ...out, ...hiddenField(e) };
  }
  if (typeof e.tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(e.tokenHash)) return null;
  return { id: e.id, label, mode: 'tunnel', tokenHash: e.tokenHash, createdAt: Number(e.createdAt) || 0, ...crossNodeField(e), ...hiddenField(e), ...ownerField(e) };
}

// `owner`: the module that created and manages the node (the hub extension, Che), absent for a machine the
// owner enrolled.
const ownerField = (e) => (typeof e.owner === 'string' && /^[a-z]{1,20}$/.test(e.owner) ? { owner: e.owner } : {});

function normalizeRegistry(raw) {
  const seen = new Set();
  const out = [];
  for (const e of Array.isArray(raw) ? raw : []) {
    const n = normalizeEntry(e);
    if (n && !seen.has(n.id)) { seen.add(n.id); out.push(n); }
  }
  return out;
}

function loadRegistry() {
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(nodesFile()).mtimeMs; } catch (_) { G.cache = { mtimeMs: 0, list: [] }; return G.cache.list; }
  if (G.cache && G.cache.mtimeMs === mtimeMs) return G.cache.list;
  let list;
  try { list = normalizeRegistry(JSON.parse(fs.readFileSync(nodesFile(), 'utf8'))); } catch (_) { list = []; }
  const changed = G.cache && G.cache.mtimeMs !== 0;
  G.cache = { mtimeMs, list };
  if (changed) setTimeout(emit, 0); // edited by hand while running
  return list;
}

function saveRegistry(list) {
  fs.mkdirSync(core().hookedDir, { recursive: true });
  const tmp = nodesFile() + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, nodesFile());
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(nodesFile()).mtimeMs; } catch (_) {}
  G.cache = { mtimeMs, list };
  emit();
}

const validNodeId = (id) => typeof id === 'string' && ID_RE.test(id);

const entryOf = (id) => loadRegistry().find((n) => n.id === id) || null;

// Enrolls a node. The clear token (node → hub) is returned ONCE (to hand to the node's hub.json);
// only its hash is stored. A direct node also brings its URL and the hub→node token, stored as is
// (the caller validated both: enroll.js).
function addNode({ id, label, mode = 'tunnel', url, hubToken, owner } = {}) {
  const nid = String(id || '').trim().toLowerCase();
  if (!ID_RE.test(nid)) throw new Error('a node id is 1-63 characters: lowercase letters, digits, ".", "_" or "-"');
  const list = loadRegistry();
  if (list.some((n) => n.id === nid)) throw new Error(`node ${nid} already exists`);
  if (list.length >= MAX_NODES) throw new Error('too many nodes');
  const token = 'hkn_' + randomBytes(32).toString('base64url');
  const entry = {
    id: nid,
    label: typeof label === 'string' && label.trim() ? label.trim().slice(0, 80) : nid,
    mode: 'tunnel',
    tokenHash: sha256(token),
    createdAt: Date.now(),
    ...ownerField({ owner }),
  };
  // ── direct mode ──
  if (mode === 'direct') {
    if (typeof url !== 'string' || !url || typeof hubToken !== 'string' || !hubToken) throw new Error('a direct node needs a url and a hub token');
    Object.assign(entry, { mode: 'direct', url: url.replace(/\/+$/, ''), token: hubToken });
  }
  saveRegistry([...list, entry]);
  if (entry.mode === 'direct' && G.started) pollSoon(entry.id);
  return { id: entry.id, label: entry.label, mode: entry.mode, token };
}

function revokeNode(id) {
  const list = loadRegistry();
  const next = list.filter((n) => n.id !== id);
  if (next.length === list.length) return false;
  saveRegistry(next);
  G.hub?.closeChannel(id, 'node revoked');
  G.lastChannel.delete(id);
  G.lastSeen.delete(id);
  G.versions.delete(id);
  G.incompatible.delete(id);
  G.direct.delete(id);
  return true;
}

// The node a token (node → hub) belongs to, or null. Tunnel nodes, and direct nodes for `leave`.
function verifyNodeToken(token) {
  if (typeof token !== 'string' || !token.startsWith('hkn_')) return null;
  const h = Buffer.from(sha256(token));
  for (const n of loadRegistry()) {
    if (typeof n.tokenHash !== 'string') continue;
    const b = Buffer.from(n.tokenHash);
    if (b.length === h.length && timingSafeEqual(b, h)) return n;
  }
  return null;
}

// The node behind a request (bearer token), or null.
function nodeOfRequest(request) {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get('authorization') || '');
  return m ? verifyNodeToken(m[1]) : null;
}

// Only a tunnel node opens a channel: a direct node is called by us.
function tunnelNodeOfRequest(request) {
  const n = nodeOfRequest(request);
  return n && n.mode === 'tunnel' ? n : null;
}

// auth.js verifier: a node token is a principal on the tunnel routes, and (V2, with
// multiMachineDrive on) on the cross-node routes, where the owner's grant adds 'cross-node'.
function nodeVerifier(token, event) {
  const p = event?.url?.pathname;
  const cross = p != null && isCrossNodePath(p) && crossNodeDriveOn();
  if (p != null && !isTunnelPath(p) && !cross) return null;
  const n = verifyNodeToken(token);
  if (!n) return null;
  return { kind: 'node', id: n.id, scopes: cross && n.crossNode === true ? ['node', 'cross-node'] : ['node'] };
}

// ─── cross-node grant (V2: agent tools across machines) ──────────────────────────────────────
// `crossNode: true` on an entry of nodes.json (a tunnel node, or a direct one holding a token to us): the owner lets that node list the machines
// (GET /api/hub/nodes) and call them through the hub (/api/hub/cross/…, server/cross.js). Off by
// default, toggled on the Machines page (POST /api/hub/nodes/cross-node), only honoured while the
// multiMachineDrive flag is on.

const crossNodeField = (e) => (e.crossNode === true ? { crossNode: true } : {});
const isCrossNodePath = (p) => p === '/api/hub/nodes' || String(p || '').startsWith('/api/hub/cross/');
const crossNodeDriveOn = () => { try { return flag('multiMachineDrive'); } catch (_) { return false; } };

const crossNodeGranted = (id) => entryOf(id)?.crossNode === true;

// → the entry's new state, or null for an unknown or non-tunnel node.
function setCrossNode(id, on) {
  const list = loadRegistry();
  const n = list.find((x) => x.id === id);
  // A tunnel node, or a direct node enrolled with its own token to us: those can call the hub.
  if (!n || (n.mode !== 'tunnel' && !n.tokenHash)) return null;
  const { crossNode: _drop, ...rest } = n;
  saveRegistry(list.map((x) => (x === n ? { ...rest, ...(on ? { crossNode: true } : {}) } : x)));
  return { id, crossNode: !!on };
}
// ─── hidden machines ─────────────────────────────────────────────────────────────────────────
// `hidden: true` on an entry of nodes.json: the machine stays enrolled and connected, but its sessions
// are left out of this hub's lists (the aggregator hands none to the session registry). Toggled on the
// Machines page (POST /api/hub/nodes/hidden). Any machine can be hidden, whatever its mode.

const hiddenField = (e) => (e.hidden === true ? { hidden: true } : {});

// → the entry's new state, or null for an unknown node.
function setHidden(id, on) {
  const list = loadRegistry();
  const n = list.find((x) => x.id === id);
  if (!n) return null;
  const { hidden: _drop, ...rest } = n;
  saveRegistry(list.map((x) => (x === n ? { ...rest, ...(on ? { hidden: true } : {}) } : x)));
  return { id, hidden: !!on };
}
// ─── end of the hidden machines ─────────────────────────────────────────────────────────────

// ─── end of the cross-node grant ────────────────────────────────────────────────────────────

// ─── state ─────────────────────────────────────────────────────────────────────────────────

function nodeStatus(id) {
  const n = entryOf(id);
  if (!n) return 'offline';
  if (G.incompatible.has(id)) return 'incompatible';
  if (n.mode === 'direct') return G.started ? G.direct.get(id)?.status || 'offline' : 'offline';
  if (G.hub?.hasChannel(id)) return 'online';
  const at = G.lastChannel.get(id);
  return G.started && at && Date.now() - at < OFFLINE_AFTER_MS ? 'online' : 'offline';
}

function listNodes() {
  return loadRegistry().map((n) => {
    const seen = G.lastSeen.get(n.id);
    return {
      id: n.id,
      label: n.label,
      mode: n.mode,
      status: nodeStatus(n.id),
      lastSeen: seen ? new Date(seen).toISOString() : null,
      version: G.versions.get(n.id) || null,
      ...(n.owner ? { owner: n.owner } : {}),
      ...(n.hidden ? { hidden: true } : {}),
    };
  });
}

function transportFor(id) {
  const n = entryOf(id);
  if (!n) return null;
  const status = () => nodeStatus(id);
  if (n.mode === 'direct') return directTransport(n, status, { onContact: () => touch(id) });
  if (!G.hub) {
    // Not started: a transport that says so instead of a null the caller would take for "unknown".
    return { mode: 'tunnel', status, request: async () => new Response(JSON.stringify({ ok: false, error: 'node offline' }), { status: 502, headers: { 'Content-Type': 'application/json' } }) };
  }
  return tunnelTransport(G.hub, id, status);
}

function onNodesChange(fn) {
  G.listeners.add(fn);
  return () => G.listeners.delete(fn);
}

function emit() {
  G.snapshot = statusSnapshot();
  for (const fn of [...G.listeners]) {
    try { fn(); } catch (_) { /* a listener's failure is its own */ }
  }
}

const statusSnapshot = () => JSON.stringify(listNodes().map((n) => [n.id, n.status]));

function touch(id) {
  G.lastSeen.set(id, Date.now());
}

// ─── direct nodes: health poll ──────────────────────────────────────────────────────────────

const pollsInFlight = new Set();

// One poll of a direct node; its result feeds nodeStatus() and fires onNodesChange on a change.
async function pollDirect(id) {
  if (pollsInFlight.has(id)) return;
  const n = entryOf(id);
  if (!n || n.mode !== 'direct') return;
  pollsInFlight.add(id);
  let r;
  try { r = await probeDirect(n); } catch (e) { r = { status: 'offline', error: e?.message || String(e) }; } finally { pollsInFlight.delete(id); }
  if (!G.started || !entryOf(id)) return;
  const prev = G.direct.get(id);
  G.direct.set(id, { status: r.status, error: r.error || null, at: Date.now() });
  if (r.status === 'online') { touch(id); if (r.version) G.versions.set(id, r.version); }
  if (r.error && r.error !== prev?.error) console.warn(`[hooked] hub: direct node ${id}: ${r.error}`);
  if (prev?.status !== r.status) emit();
}

// Right after enrolment the node has not written its hub.json yet (it refuses our token for a
// moment): a few early polls instead of waiting DIRECT_POLL_MS for the next round.
function pollSoon(id) {
  pollDirect(id);
  for (const ms of [2_000, 5_000, 10_000]) {
    const t = setTimeout(() => { if (G.started && G.direct.get(id)?.status !== 'online') pollDirect(id); }, ms);
    t.unref?.();
  }
}

function pollAllDirect() {
  for (const n of loadRegistry()) if (n.mode === 'direct') pollDirect(n.id);
}

// ─── lifecycle ─────────────────────────────────────────────────────────────────────────────

function startNodes() {
  if (G.started) return;
  G.started = true;
  loadRegistry();
  G.hub = createTunnelHub({
    verify: tunnelNodeOfRequest,
    onConnect(id, { version, compatible }) {
      touch(id);
      if (version) G.versions.set(id, version);
      if (compatible) { G.incompatible.delete(id); G.lastChannel.set(id, Date.now()); } else G.incompatible.add(id);
      emit();
    },
    onDisconnect(id) {
      touch(id);
      G.lastChannel.set(id, Date.now());
      emit();
    },
    onContact: touch,
  });
  core().registerTokenVerifier(VERIFIER, nodeVerifier);
  G.snapshot = statusSnapshot();
  G.timer = setInterval(() => {
    const snap = statusSnapshot();
    if (snap !== G.snapshot) emit();
  }, OFFLINE_CHECK_MS);
  G.timer.unref?.();
  pollAllDirect();
  G.directTimer = setInterval(pollAllDirect, DIRECT_POLL_MS);
  G.directTimer.unref?.();
}

function stopNodes() {
  if (!G.started) return;
  G.started = false;
  core().unregisterTokenVerifier(VERIFIER);
  clearInterval(G.timer);
  G.timer = null;
  clearInterval(G.directTimer);
  G.directTimer = null;
  G.direct.clear();
  const hub = G.hub;
  G.hub = null;
  hub?.close('hub stopped');
  G.lastChannel.clear();
  emit();
}

const nodesRunning = () => G.started;

// The routes' handlers (api.js). Closed with 503 while the hub is stopped.
const stopped = () => new Response(JSON.stringify({ ok: false, error: 'the hub is not running' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
const tunnelRoutes = {
  tunnel: (request) => (G.hub ? G.hub.handleTunnel(request) : stopped()),
  response: (request, reqId) => (G.hub ? G.hub.handleResponse(request, reqId) : stopped()),
  body: (request, reqId) => (G.hub ? G.hub.handleBody(request, reqId) : stopped()),
  chunk: (request, reqId, searchParams) => (G.hub ? G.hub.handleChunk(request, reqId, searchParams) : stopped()),
  probe: (request) => (G.hub ? G.hub.handleProbe(request) : stopped()),
  leave: (request) => leave(request),
};

// POST /api/hub/tunnel/leave: a node unenrols itself (the node-side CLI). Same check as the
// tunnel (bearer node token, X-Hooked-Node naming that node), then revokeNode: its channel closes
// and its token stops working. Works whether or not the hub is running.
function leave(request) {
  const res = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  const node = nodeOfRequest(request);
  if (!node) return res(401, { ok: false, error: 'node authentication required' });
  const claimed = request.headers.get('x-hooked-node');
  if (!claimed) return res(400, { ok: false, error: 'X-Hooked-Node is required' });
  if (claimed !== node.id) return res(403, { ok: false, error: 'this token belongs to another node' });
  revokeNode(node.id);
  return res(200, { ok: true, nodeId: node.id });
}

export {
  nodesFile, OFFLINE_AFTER_MS,
  DIRECT_POLL_MS,
  startNodes, stopNodes, nodesRunning, pollDirect,
  listNodes, transportFor, onNodesChange,
  addNode, revokeNode, validNodeId, verifyNodeToken, nodeVerifier, normalizeRegistry, isTunnelPath,
  tunnelRoutes,
  crossNodeGranted, setCrossNode, isCrossNodePath, setHidden,
};
