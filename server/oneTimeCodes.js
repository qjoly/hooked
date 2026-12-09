/*
 * One-time codes and failed-attempt limits, shared by everything that trades a short code for a
 * credential: the pairing codes of the apps (server/pairing.js), the hub's enrolment codes
 * (extensions/hub/server/enroll.js, through ctx), and the password login's limit (server/auth.js).
 *
 *   createCodeStore(key, { ttlMs, maxTtlMs, maxPending })
 *     → { create(meta, { ttlMs }), list(), cancel(id), match(rawCode), consume(id), clear(), records() }
 *   createAttemptLimiter(key, { windowMs, max })
 *     → { allowed(k) → { allowed, retryAfter }, fail(k), succeed(k), clear() }
 *   normalizeCode(raw) → 'ABCD-EFGH' | null
 *
 * A code is `XXXX-XXXX` over an alphabet without look-alikes (no 0/O/1/I), case and separators
 * ignored when typed, single use. Only its sha256 is kept, in memory: a restart drops every pending
 * code. Matching compares every pending hash in constant time, with no early exit. State is pinned
 * on globalThis by `key`, so a re-execution of the module (npm run live, an extension's hot update)
 * keeps the pending codes and the counters.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_RE = /^[A-Z2-9]{4}-[A-Z2-9]{4}$/;
const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
const pinned = (key, init) => (globalThis[Symbol.for(key)] ??= init());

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

function createCodeStore(key, { ttlMs = 15 * 60 * 1000, maxTtlMs = 60 * 60 * 1000, maxPending = 20 } = {}) {
  const codes = pinned(key, () => new Map()); // id → { id, hash, expiresAt, ...meta }
  const prune = () => { const t = Date.now(); for (const [id, c] of codes) if (c.expiresAt <= t) codes.delete(id); };
  const view = ({ hash: _h, ...rest }) => ({ ...rest, expiresAt: new Date(rest.expiresAt).toISOString() });
  return {
    // → { id, code, expiresAt, ...meta }: the clear code, returned once.
    create(meta = {}, { ttlMs: ttl } = {}) {
      prune();
      if (codes.size >= maxPending) throw new Error('too many pending codes, cancel some first');
      const code = generateCode();
      const life = Number.isFinite(ttl) && ttl > 0 ? Math.min(ttl, maxTtlMs) : ttlMs;
      const rec = { ...meta, id: randomBytes(8).toString('hex'), hash: sha256(code), expiresAt: Date.now() + life };
      codes.set(rec.id, rec);
      return { ...view(rec), code };
    },
    list() { prune(); return [...codes.values()].map(view); },
    cancel: (id) => codes.delete(String(id || '')),
    // The pending record (meta included) a typed code matches, or null.
    match(raw) {
      prune();
      const code = normalizeCode(raw);
      if (!code) return null;
      const h = Buffer.from(sha256(code));
      let found = null;
      for (const c of codes.values()) {
        const b = Buffer.from(c.hash);
        if (b.length === h.length && timingSafeEqual(b, h) && !found) found = c;
      }
      return found;
    },
    consume: (id) => codes.delete(id),
    clear: () => codes.clear(),
    records: () => [...codes.values()].map((c) => ({ ...c })),
  };
}

function createAttemptLimiter(key, { windowMs = 15 * 60 * 1000, max = 10 } = {}) {
  const failures = pinned(key, () => new Map()); // key → [timestamps of failed attempts]
  const recent = (k) => {
    const t = Date.now();
    const list = (failures.get(k) || []).filter((x) => t - x < windowMs);
    if (list.length) failures.set(k, list); else failures.delete(k);
    return list;
  };
  return {
    allowed(k) {
      const list = recent(k || '?');
      if (list.length < max) return { allowed: true, retryAfter: 0 };
      return { allowed: false, retryAfter: Math.ceil((list[0] + windowMs - Date.now()) / 1000) };
    },
    fail(k) {
      const key2 = k || '?';
      failures.set(key2, [...recent(key2), Date.now()]);
      // Bounded: an attacker rotating addresses must not grow the map forever.
      if (failures.size > 10000) failures.delete(failures.keys().next().value);
    },
    succeed: (k) => failures.delete(k || '?'),
    clear: () => failures.clear(),
  };
}

export { ALPHABET, CODE_RE, normalizeCode, createCodeStore, createAttemptLimiter };
