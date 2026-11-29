/*
 * Pairing codes: a short one-time code the owner creates in Settings → Access ("Pair a device"),
 * that an app exchanges for a device token (POST /api/auth/pair). The pairing link carries the
 * code instead of the token itself:
 *
 *   hooked://connect?host=<host>&port=<port>[&https=1]&code=ABCD-EFGH
 *
 * so a link that leaks (a screenshot, a chat history) is worthless after 15 minutes or once used.
 *
 *   createPairCode({ name, scopes }) → { id, code, name, scopes, expiresAt }: the clear code, ONCE
 *   listPairCodes()                  → [{ id, name, scopes, expiresAt }] pending (never the code)
 *   cancelPairCode(id)               → boolean
 *   exchangePairCode(body, { ip, createToken }) → { status, body, headers? }
 *
 * A code is `XXXX-XXXX` over an alphabet without look-alikes (no 0/O/1/I), valid 15 minutes, single
 * use. Only its sha256 is kept, in memory, pinned on globalThis: a restart drops every pending code,
 * and nothing about them touches the disk. Failed exchanges count against the password login's
 * per-IP limit (server/auth.js): both are guesses at a credential.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIR_TTL_MS = 15 * 60 * 1000;
const MAX_PENDING = 20;
const CODE_RE = /^[A-Z2-9]{4}-[A-Z2-9]{4}$/;
const SCOPES = ['read', 'drive'];

const G = (globalThis[Symbol.for('hooked.auth.pair')] ??= { codes: new Map() }); // id → { id, hash, name, scopes, expiresAt }

const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
const now = () => Date.now();

// The canonical form of a code as typed: case and separators do not matter. null if it cannot be one.
function normalizePairCode(raw) {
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

const cleanName = (name) => (typeof name === 'string' && name.trim() ? name.trim().slice(0, 80) : '');

function cleanScopes(scopes) {
  const sc = [...new Set((Array.isArray(scopes) ? scopes : ['read']).filter((s) => SCOPES.includes(s)))];
  if (sc.includes('drive') && !sc.includes('read')) sc.unshift('read');
  return sc.length ? sc : ['read'];
}

const publicCode = (c) => ({ id: c.id, name: c.name, scopes: [...c.scopes], expiresAt: new Date(c.expiresAt).toISOString() });

function createPairCode({ name, scopes } = {}) {
  prune();
  if (G.codes.size >= MAX_PENDING) throw new Error('too many pending pairing codes, cancel some first');
  const code = generateCode();
  const rec = { id: randomBytes(8).toString('hex'), hash: sha256(code), name: cleanName(name), scopes: cleanScopes(scopes), expiresAt: now() + PAIR_TTL_MS };
  G.codes.set(rec.id, rec);
  return { ...publicCode(rec), code };
}

function listPairCodes() {
  prune();
  return [...G.codes.values()].map(publicCode);
}

const cancelPairCode = (id) => G.codes.delete(String(id || ''));

// The pending record a clear code matches, or null. Every hash is compared in constant time, with
// no early exit.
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

const reply = (status, body, headers) => ({ status, body, headers });
const err = (status, error, headers) => reply(status, { ok: false, error }, headers);

/**
 * POST /api/auth/pair's logic. `createToken({ name, scopes })` is server/auth.js's
 * createDeviceToken; `gate(ip)` / `fail(ip)` its login limiter (injected, so this stays testable).
 * The code is consumed only once the token exists.
 */
function exchangePairCode(body, { ip = '', createToken, gate = () => ({ allowed: true }), fail = () => {} } = {}) {
  const g = gate(ip);
  if (!g.allowed) return err(429, 'too many failed attempts, try again later', { 'Retry-After': String(g.retryAfter || 60) });
  if (!body || typeof body !== 'object' || typeof body.code !== 'string') return err(400, 'expected { code, name? }');
  const code = normalizePairCode(body.code);
  const rec = code && matchCode(code);
  if (!rec) {
    fail(ip);
    return err(401, 'unknown or expired pairing code');
  }
  const name = cleanName(body.name) || rec.name || 'device';
  let created;
  try {
    created = createToken({ name, scopes: rec.scopes });
  } catch (e) {
    return err(409, e?.message || String(e));
  }
  G.codes.delete(rec.id);
  return reply(200, { ok: true, token: created.token, id: created.id, name: created.name, scopes: created.scopes });
}

// The pairing link an app opens. `origin` is how the browser reached us (through a proxy if any).
function pairingLink(origin, code) {
  let u;
  try { u = new URL(origin); } catch (_) { return null; }
  const https = u.protocol === 'https:';
  const port = u.port || (https ? '443' : '80');
  const q = new URLSearchParams({ host: u.hostname.replace(/^\[|\]$/g, ''), port });
  if (https) q.set('https', '1');
  q.set('code', code);
  return 'hooked://connect?' + q.toString();
}

// For tests.
const _resetPairing = () => G.codes.clear();

export { PAIR_TTL_MS, normalizePairCode, createPairCode, listPairCodes, cancelPairCode, exchangePairCode, pairingLink, _resetPairing };
