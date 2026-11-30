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
 * Codes are the core's one-time codes (server/oneTimeCodes.js through ctx: XXXX-XXXX, hashed, in
 * memory, single use), valid 15 minutes. Failed exchanges are rate limited per client like the
 * password login (10 failures / 15 min), in a bucket of their own.
 */
import { core } from './core.js';

const CODE_TTL_MS = 15 * 60 * 1000;

// The core's one-time codes and attempt limits (server/oneTimeCodes.js, through ctx), made on first
// use: the context only exists once the extension started.
let codes = null;
let limit = null;
const store = () => (codes ??= core().createCodeStore('hooked.hub.enroll.codes', { ttlMs: CODE_TTL_MS, maxPending: 20 }));
const limiter = () => (limit ??= core().createAttemptLimiter('hooked.hub.enroll.failures', { windowMs: 15 * 60 * 1000, max: 10 }));

const cleanLabel = (label) => (typeof label === 'string' && label.trim() ? label.trim().slice(0, 80) : '');

function createCode({ label, nodeId, owner, ttlMs } = {}) {
  const meta = { label: cleanLabel(label) };
  if (typeof nodeId === 'string' && nodeId) meta.nodeId = nodeId;
  if (typeof owner === 'string' && /^[a-z]{1,20}$/.test(owner)) meta.owner = owner;
  const c = store().create(meta, { ttlMs });
  return { id: c.id, code: c.code, label: c.label, expiresAt: c.expiresAt };
}

const listCodes = () => store().list().map((c) => ({ id: c.id, label: c.label, expiresAt: c.expiresAt }));
const cancelCode = (id) => store().cancel(id);
const enrollAllowed = (ip) => limiter().allowed(ip);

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
  const rec = store().match(body.code);
  if (!rec) {
    limiter().fail(ip);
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
  store().consume(rec.id);
  return reply(200, { ok: true, nodeId: added.id, token: added.token, ...(mode === 'direct' ? { mode: 'direct' } : {}) });
}

// For tests.
const _resetEnroll = () => { store().clear(); limiter().clear(); };
const _codeRecords = () => store().records();

export {
  CODE_TTL_MS,
  createCode, listCodes, cancelCode, enroll, enrollAllowed, directUrlProblem,
  _resetEnroll, _codeRecords,
};
