/*
 * Proxy authentication: the identity a reverse proxy in front of hooked asserts (oauth2-proxy as a
 * Traefik forwardAuth, for one), trusted only as a JWT whose signature, issuer, audience and expiry
 * check out against a key hooked holds. A request without it, or with one that does not verify,
 * falls back to hooked's own credentials (bearer, cookie): the login page then asks for the
 * password. Off unless HOOKED_PROXY_AUTH_KEY_FILE is set and the proxyAuth feature flag is on
 * (settings.json featureFlags.proxyAuth, checked by server/auth.js: authenticate).
 *
 *   HOOKED_PROXY_AUTH_KEY_FILE   PEM public key or certificate of the issuer's signing key
 *   HOOKED_PROXY_AUTH_ISSUER     the `iss` the token must carry (required)
 *   HOOKED_PROXY_AUTH_AUDIENCE   an `aud` the token must carry (required)
 *   HOOKED_PROXY_AUTH_HEADER     the header holding the token (default x-auth-request-access-token)
 *   HOOKED_PROXY_AUTH_GROUP      a group the token's `groups` claim must hold (optional)
 *
 * The header itself proves nothing: anyone may send it on a route the proxy does not cover. What
 * counts is a token the issuer signed for this audience. Its holder is the owner, as with the
 * password login, and like a cookie it rides along with every browser request: writes get the
 * same Origin check (server/auth.js: guardDecision).
 */
import fs from 'node:fs';
import { createPublicKey, verify as cryptoVerify, constants } from 'node:crypto';

const DEFAULT_HEADER = 'x-auth-request-access-token';
const SKEW_S = 60;
const MAX_TOKEN = 16 * 1024;

// alg → how to verify it. HS* (a shared secret) and `none` are refused.
const ALGS = {
  RS256: { kty: 'rsa', hash: 'sha256' },
  RS384: { kty: 'rsa', hash: 'sha384' },
  RS512: { kty: 'rsa', hash: 'sha512' },
  PS256: { kty: 'rsa', hash: 'sha256', pss: true },
  PS384: { kty: 'rsa', hash: 'sha384', pss: true },
  PS512: { kty: 'rsa', hash: 'sha512', pss: true },
  ES256: { kty: 'ec', hash: 'sha256' },
  ES384: { kty: 'ec', hash: 'sha384' },
  ES512: { kty: 'ec', hash: 'sha512' },
};

const G = (globalThis[Symbol.for('hooked.proxyAuth')] ??= { key: null });

function b64json(part) {
  try {
    const v = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch (_) {
    return null;
  }
}

/**
 * The claims of `token` when it verifies, else null. Pure but for `now`.
 * opts: { key: KeyObject, issuer, audience, group?, now?: seconds }
 */
function verifyJwt(token, { key, issuer, audience, group = '', now = Math.floor(Date.now() / 1000) } = {}) {
  if (typeof token !== 'string' || token.length > MAX_TOKEN || !key || !issuer || !audience) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return null;
  const header = b64json(parts[0]);
  const claims = b64json(parts[1]);
  if (!header || !claims) return null;
  const alg = ALGS[header.alg];
  if (!alg || key.asymmetricKeyType !== alg.kty) return null;
  let ok = false;
  try {
    ok = cryptoVerify(alg.hash, Buffer.from(`${parts[0]}.${parts[1]}`), {
      key,
      ...(alg.kty === 'ec' ? { dsaEncoding: 'ieee-p1363' } : {}),
      ...(alg.pss ? { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST } : {}),
    }, Buffer.from(parts[2], 'base64url'));
  } catch (_) {
    return null;
  }
  if (!ok) return null;
  if (claims.iss !== issuer) return null;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(audience)) return null;
  if (typeof claims.exp !== 'number' || claims.exp + SKEW_S <= now) return null;
  if (typeof claims.nbf === 'number' && claims.nbf - SKEW_S > now) return null;
  if (group && !(Array.isArray(claims.groups) && claims.groups.includes(group))) return null;
  return claims;
}

function config() {
  const e = process.env;
  if (!e.HOOKED_PROXY_AUTH_KEY_FILE) return null;
  return {
    keyFile: e.HOOKED_PROXY_AUTH_KEY_FILE,
    issuer: e.HOOKED_PROXY_AUTH_ISSUER || '',
    audience: e.HOOKED_PROXY_AUTH_AUDIENCE || '',
    header: (e.HOOKED_PROXY_AUTH_HEADER || DEFAULT_HEADER).toLowerCase(),
    group: e.HOOKED_PROXY_AUTH_GROUP || '',
  };
}

// The key of `file`, re-read when its mtime changes (a mounted Secret is updated in place). A
// certificate gives its public key. null when it cannot be read: proxy auth then lets nobody in.
function keyOf(file) {
  let mtimeMs;
  try { mtimeMs = fs.statSync(file).mtimeMs; } catch (_) { return null; }
  if (G.key && G.key.file === file && G.key.mtimeMs === mtimeMs) return G.key.value;
  let value = null;
  try {
    value = createPublicKey(fs.readFileSync(file));
  } catch (e) {
    console.warn(`[hooked] proxy auth: cannot read the key in ${file}: ${e?.message || e}`);
  }
  G.key = { file, mtimeMs, value };
  return value;
}

/** The owner principal for a request carrying a valid proxy token, else null. */
function proxyPrincipal(headers, cfg = config()) {
  if (!cfg) return null;
  const token = headers?.get(cfg.header);
  if (!token) return null;
  const claims = verifyJwt(token.trim(), { key: keyOf(cfg.keyFile), issuer: cfg.issuer, audience: cfg.audience, group: cfg.group });
  if (!claims) return null;
  const name = [claims.preferred_username, claims.email, claims.sub].find((v) => typeof v === 'string' && v) || null;
  return { kind: 'user', id: 'owner', name, scopes: ['read', 'drive', 'admin'], via: 'proxy' };
}

export { verifyJwt, proxyPrincipal, config as proxyAuthConfig, DEFAULT_HEADER as PROXY_AUTH_DEFAULT_HEADER };
