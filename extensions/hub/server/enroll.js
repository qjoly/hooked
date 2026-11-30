/*
 * Node enrolment: one-time codes the owner creates on the hub (Machines page → Add a machine), and
 * the public exchange of a code for a node token (POST /api/hub/enroll, run by `mise run hub-join`
 * on the new machine).
 *
 *   createCode({ label })   → { id, code, label, expiresAt }: the clear code, returned ONCE
 *   createCode({ label, nodeId, owner, ttlMs })  a code bound to one node id (any other id is
 *                           refused, the code stays usable), whose node is marked `owner` in
 *                           nodes.json: the Che controller's workspaces (the hub extension, Che)
 *   listCodes()             → [{ id, label, expiresAt }] pending (never the code)
 *   cancelCode(id)          → boolean
 *   enroll({ code, nodeId, label }, { ip, addNode }) → { status, body }  (see the route's contract)
 *   enroll({ code, nodeId, label, mode: 'direct', url, hubToken }, …)   optional direct mode: the
 *                           hub will call the node at `url` with `hubToken` (directUrlProblem)
 *
 * A code is `XXXX-XXXX` over an alphabet without look-alikes (no 0/O/1/I), valid 15 minutes, single
 * use. Only its sha256 is kept, in memory, pinned on globalThis: a hooked restart drops every pending
 * code (the user creates a new one), and nothing about them ever touches the disk.
 *
 * Failed exchanges are rate limited per IP like the password login (10 failures / 15 min).
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_TTL_MS = 15 * 60 * 1000;
const MAX_PENDING = 20;
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const FAIL_MAX = 10;
const CODE_RE = /^[A-Z2-9]{4}-[A-Z2-9]{4}$/;

const G = (globalThis[Symbol.for('hooked.hub.enroll')] ??= {
  codes: new Map(),    // id → { id, hash, label, expiresAt }
  failures: new Map(), // ip → [timestamps of failed exchanges]
});

const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
const now = () => Date.now();

// The canonical form of a code as typed: case and separators do not matter. null if it cannot be one.
function normalizeCode(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.length !== 8) return null;
  const code = s.slice(0, 4) + '-' + s.slice(4);
  return CODE_RE.test(code) ? code : null;
}

function generateCode() {
  let s = '';
  for (let i = 0; i < 8; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return s.slice(0, 4) + '-' + s.slice(4);
}

function prune() {
  const t = now();
  for (const [id, c] of G.codes) if (c.expiresAt <= t) G.codes.delete(id);
}

const cleanLabel = (label) => (typeof label === 'string' && label.trim() ? label.trim().slice(0, 80) : '');

function createCode({ label, nodeId, owner, ttlMs } = {}) {
  prune();
  if (G.codes.size >= MAX_PENDING) throw new Error('too many pending codes, cancel some first');
  const code = generateCode();
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.min(ttlMs, 60 * 60 * 1000) : CODE_TTL_MS;
  const rec = { id: randomBytes(8).toString('hex'), hash: sha256(code), label: cleanLabel(label), expiresAt: now() + ttl };
  if (typeof nodeId === 'string' && nodeId) rec.nodeId = nodeId;
  if (typeof owner === 'string' && /^[a-z]{1,20}$/.test(owner)) rec.owner = owner;
  G.codes.set(rec.id, rec);
  return { id: rec.id, code, label: rec.label, expiresAt: new Date(rec.expiresAt).toISOString() };
}

function listCodes() {
  prune();
  return [...G.codes.values()].map((c) => ({ id: c.id, label: c.label, expiresAt: new Date(c.expiresAt).toISOString() }));
}

const cancelCode = (id) => G.codes.delete(String(id || ''));

// The pending record a clear code matches, or null. Every pending hash is compared (constant time,
// no early exit), so the timing says nothing about which code, or how much of it, was close.
function matchCode(code) {
  prune();
  const h = Buffer.from(sha256(code));
  let found = null;
  for (const c of G.codes.values()) {
    const b = Buffer.from(c.hash);
    if (b.length === h.length && timingSafeEqual(b, h) && !found) found = c;
  }
  return found;
}

// ─── rate limit (mirrors server/auth.js's login limiter) ───────────────────────────────────

function recentFailures(ip) {
  const t = now();
  const list = (G.failures.get(ip) || []).filter((x) => t - x < FAIL_WINDOW_MS);
  if (list.length) G.failures.set(ip, list); else G.failures.delete(ip);
  return list;
}

function enrollAllowed(ip) {
  const list = recentFailures(ip || '?');
  if (list.length < FAIL_MAX) return { allowed: true, retryAfter: 0 };
  return { allowed: false, retryAfter: Math.ceil((list[0] + FAIL_WINDOW_MS - now()) / 1000) };
}

function noteFailure(ip) {
  const key = ip || '?';
  G.failures.set(key, [...recentFailures(key), now()]);
  if (G.failures.size > 10000) G.failures.delete(G.failures.keys().next().value);
}

// ─── direct mode ───────────────────────────────────────────────────────────────────────────
// The node's URL as the hub will call it carries the hub→node token on every request: https, or
// plain http on a loopback host only (a node on the same machine, tests). A private LAN address is
// NOT accepted over http: anyone on that network would read the token.

const HUB_TOKEN_RE = /^[A-Za-z0-9_-]{32,256}$/;

function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h) || h.endsWith('.localhost');
}

// Why a direct node URL is refused, or null.
function directUrlProblem(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048) return 'a direct node needs its url';
  let u;
  try { u = new URL(raw.trim()); } catch (_) { return `"${raw}" is not a URL`; }
  if (u.username || u.password) return 'the node URL must not carry credentials';
  if (u.search || u.hash) return 'the node URL must not carry a query or a fragment';
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && isLoopbackHost(u.hostname)) return null;
  if (u.protocol === 'http:') return `${u.origin} is plain http: the hub's token would travel in clear (use https, or a loopback host)`;
  return `${u.origin}: only https (or http on loopback) is supported`;
}

// The URL as stored: no trailing slash.
const normalizeDirectUrl = (raw) => {
  const u = new URL(raw.trim());
  return (u.origin + u.pathname).replace(/\/+$/, '');
};

// ─── the exchange ──────────────────────────────────────────────────────────────────────────

const reply = (status, body, headers) => ({ status, body, headers });
const err = (status, error, headers) => reply(status, { ok: false, error }, headers);

/**
 * POST /api/hub/enroll's logic, pure apart from the code store and `addNode` (nodes.js, injected).
 * The code is consumed only once the node exists: a taken node id (409) or a bad one (400) leaves it
 * usable, so the user retries with another name.
 */
function enroll(body, { ip = '', addNode, idOk = () => true } = {}) {
  const gate = enrollAllowed(ip);
  if (!gate.allowed) return err(429, 'too many failed attempts, try again later', { 'Retry-After': String(gate.retryAfter) });
  if (!body || typeof body !== 'object' || typeof body.code !== 'string' || typeof body.nodeId !== 'string') {
    return err(400, 'expected { code, nodeId, label? }');
  }
  const code = normalizeCode(body.code);
  const rec = code && matchCode(code);
  if (!rec) {
    noteFailure(ip);
    return err(401, 'unknown or expired enrolment code');
  }
  const nodeId = body.nodeId.trim().toLowerCase();
  if (!idOk(nodeId)) return err(400, 'a node id is 1-63 characters: lowercase letters, digits, ".", "_" or "-"');
  if (rec.nodeId && rec.nodeId !== nodeId) return err(400, `this code enrolls the machine "${rec.nodeId}" only (--name ${rec.nodeId})`);
  const label = cleanLabel(body.label) || rec.label || nodeId;
  const mode = body.mode == null || body.mode === 'tunnel' ? 'tunnel' : body.mode;
  let direct = {};
  if (mode === 'direct') {
    const problem = directUrlProblem(body.url);
    if (problem) return err(400, problem);
    if (typeof body.hubToken !== 'string' || !HUB_TOKEN_RE.test(body.hubToken)) return err(400, 'a direct node needs a hubToken (32-256 characters: letters, digits, "_" or "-")');
    direct = { mode: 'direct', url: normalizeDirectUrl(body.url), hubToken: body.hubToken };
  } else if (mode !== 'tunnel') {
    return err(400, `mode "${body.mode}" is not "tunnel" or "direct"`);
  }
  let added;
  try {
    added = addNode({ id: nodeId, label, ...direct, ...(rec.owner ? { owner: rec.owner } : {}) });
  } catch (e) {
    const msg = e?.message || String(e);
    return err(/already exists/.test(msg) ? 409 : 400, msg);
  }
  G.codes.delete(rec.id);
  return reply(200, { ok: true, nodeId: added.id, token: added.token, ...(mode === 'direct' ? { mode: 'direct' } : {}) });
}

// For tests.
const _resetEnroll = () => { G.codes.clear(); G.failures.clear(); };
const _codeRecords = () => [...G.codes.values()].map((c) => ({ ...c }));

export {
  ALPHABET, CODE_TTL_MS, CODE_RE,
  normalizeCode, createCode, listCodes, cancelCode, enroll, enrollAllowed, directUrlProblem,
  _resetEnroll, _codeRecords,
};
