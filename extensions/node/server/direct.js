/*
 * Direct mode (optional): the hub calls this node's API over HTTPS instead of the node opening a
 * tunnel. The hub presents the token this node chose at enrolment (`hub-join --direct`); hub.json
 * keeps only its sha256 (`hubTokenHash`).
 *
 * createHubVerifier() builds the auth verifier (server/auth.js: registerTokenVerifier) that turns
 * that token into a principal { kind: 'hub', id: <hubUrl>, scopes: ['read', 'drive'], check }.
 * `check(method, pathname)` is what guardDecision holds the principal to: the SAME rules as a
 * tunnel request (filter.js: checkRequest) — the hooked API only, never the auth or tunnel paths,
 * `allow.*` for the risky routes, and writes only with this node's own multiMachineDrive flag. A
 * write body naming bypassPermissions is checked here too (filter.js: checkBody), the body read
 * from a clone of the request.
 *
 * The token only means something when the API requires credentials at all: a node in direct mode
 * must run with auth `tokens` or `login` (Settings → Access) as soon as it listens beyond loopback.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { checkRequest, checkBody } from './filter.js';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');

function sameHash(token, hash) {
  const a = Buffer.from(sha256(token));
  const b = Buffer.from(String(hash));
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * → fn(token, event) → principal | null.
 *   config: { hubUrl, hubTokenHash, allow }; driveOn(): the node's multiMachineDrive flag, read on
 *   every request; onCall(): bookkeeping (last time the hub called).
 */
export function createHubVerifier({ hubUrl, hubTokenHash, allow = {} }, { driveOn = () => false, onCall = () => {} } = {}) {
  return async function hubVerifier(token, event) {
    if (typeof token !== 'string' || !token || !sameHash(token, hubTokenHash)) return null;
    onCall();
    let bodyRefusal = null;
    const req = event?.request;
    const method = String(req?.method || 'GET').toUpperCase();
    // Every write body is checked (not only when bypass is refused): checkBody also refuses, whatever
    // allow says, what the hub may never send (a Claude Code upgrade through /api/claude).
    if (req && !SAFE.has(method) && req.body) {
      try {
        const bytes = Buffer.from(await req.clone().arrayBuffer());
        bodyRefusal = checkBody(bytes, { allow, path: event?.url?.pathname || '' });
      } catch (_) {
        bodyRefusal = { status: 400, error: 'unreadable request body' };
      }
    }
    return {
      kind: 'hub',
      id: hubUrl,
      scopes: ['read', 'drive'],
      check(m, pathname) {
        // OPTIONS (a CORS preflight) is not something a hub sends; checkRequest refuses it (405).
        return checkRequest({ method: m, path: pathname }, { allow, drive: driveOn() === true }) || bodyRefusal;
      },
    };
  };
}
