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
 * Codes come from server/oneTimeCodes.js (XXXX-XXXX, hashed, in memory, single use), valid 15
 * minutes. Failed exchanges count against the password login's per-IP limit (server/auth.js): both
 * are guesses at a credential.
 */
import { createCodeStore, normalizeCode as normalizePairCode } from './oneTimeCodes.js';

const PAIR_TTL_MS = 15 * 60 * 1000;
const SCOPES = ['read', 'drive'];
const store = createCodeStore('hooked.auth.pair', { ttlMs: PAIR_TTL_MS });

const cleanName = (name) => (typeof name === 'string' && name.trim() ? name.trim().slice(0, 80) : '');

function cleanScopes(scopes) {
  const sc = [...new Set((Array.isArray(scopes) ? scopes : ['read']).filter((s) => SCOPES.includes(s)))];
  if (sc.includes('drive') && !sc.includes('read')) sc.unshift('read');
  return sc.length ? sc : ['read'];
}

const publicCode = (c) => ({ id: c.id, name: c.name, scopes: [...c.scopes], expiresAt: c.expiresAt });

function createPairCode({ name, scopes } = {}) {
  const c = store.create({ name: cleanName(name), scopes: cleanScopes(scopes) });
  return { ...publicCode(c), code: c.code };
}

const listPairCodes = () => store.list().map(publicCode);
const cancelPairCode = (id) => store.cancel(id);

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
  const rec = store.match(body.code);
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
  store.consume(rec.id);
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
const _resetPairing = () => store.clear();

export { PAIR_TTL_MS, normalizePairCode, createPairCode, listPairCodes, cancelPairCode, exchangePairCode, pairingLink, _resetPairing };
