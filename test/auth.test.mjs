/*
 * server/auth.js — password hashing, device tokens, pluggable verifiers, the request guard
 * (pure), the login rate limit, and the settings key. auth.json lives in a tmpdir.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
// Test credentials are generated per run: no literal in the repo looks like a secret.
const fake = (prefix = '') => prefix + randomBytes(9).toString('base64url');
const PW_A = fake('pw-'), PW_B = fake('pw-'), PW_C = fake('pw-'), PW_WRONG = fake('pw-'), NODE_SECRET = fake();

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-auth-'));
process.env.HOOKED_DATA_DIR = TMP;

let auth, settings;
beforeAll(async () => {
  auth = await import('../server/auth.js');
  settings = await import('../server/settings.js');
});
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

// A minimal SvelteKit-like event.
function ev(headers = {}, url = 'http://localhost:4123/api/sessions') {
  return { url: new URL(url), request: new Request(url, { headers }), getClientAddress: () => '127.0.0.1' };
}

describe('settings: auth', () => {
  it('defaults to off and sanitizes unknown values', () => {
    expect(settings.SETTINGS_DEFAULTS.auth).toBe('off');
    expect(settings.sanitizeSettings({}).auth).toBe('off');
    expect(settings.sanitizeSettings({ auth: 'login' }).auth).toBe('login');
    expect(settings.sanitizeSettings({ auth: 'tokens' }).auth).toBe('tokens');
    expect(settings.sanitizeSettings({ auth: 'root' }).auth).toBe('off');
  });

  it('authRequired / authMode follow the setting', () => {
    expect(auth.authRequired({ auth: 'off' })).toBe(false);
    expect(auth.authRequired({ auth: 'login' })).toBe(true);
    expect(auth.authRequired({ auth: 'tokens' })).toBe(true);
    expect(auth.authRequired({})).toBe(false);
    expect(auth.authMode()).toBe('off'); // no settings.json yet
  });
});

describe('password', () => {
  it('hashes with scrypt and verifies', async () => {
    const rec = await auth.hashPassword(PW_A);
    expect(rec.algo).toBe('scrypt');
    expect(rec.hash).not.toContain('correct');
    expect(await auth.checkPasswordHash(PW_A, rec)).toBe(true);
    expect(await auth.checkPasswordHash('wrong horse', rec)).toBe(false);
    expect(await auth.checkPasswordHash(PW_A, null)).toBe(false);
    // two hashes of one password differ (random salt)
    expect((await auth.hashPassword(PW_A)).hash).not.toBe(rec.hash);
  });

  it('stores the hash in auth.json, mode 0600', async () => {
    expect(auth.hasPassword()).toBe(false);
    await expect(auth.setPassword('short')).rejects.toThrow(/8 characters/);
    await auth.setPassword(PW_B);
    expect(auth.hasPassword()).toBe(true);
    expect(await auth.verifyPassword(PW_B)).toBe(true);
    expect(await auth.verifyPassword(PW_WRONG)).toBe(false);
    const raw = fs.readFileSync(auth.AUTH_FILE, 'utf8');
    expect(raw).not.toContain(PW_B);
    expect(fs.statSync(auth.AUTH_FILE).mode & 0o777).toBe(0o600);
  });

  it('changing the password signs every session out', async () => {
    const s = auth.createSession();
    expect(auth.sessionPrincipal(s.id)).toMatchObject({ kind: 'user', via: 'cookie' });
    await auth.setPassword(PW_C);
    expect(auth.sessionPrincipal(s.id)).toBeNull();
  });
});

describe('sessions', () => {
  it('cookie → user principal in login mode only, and logout drops it', async () => {
    const s = auth.createSession({ ua: 'test' });
    expect(fs.readFileSync(auth.AUTH_FILE, 'utf8')).not.toContain(s.id);
    const cookie = `other=1; ${auth.SESSION_COOKIE}=${s.id}`;
    expect(await auth.authenticate(ev({ cookie }), 'login')).toMatchObject({ kind: 'user', id: 'owner', via: 'cookie' });
    expect(await auth.authenticate(ev({ cookie }), 'tokens')).toBeNull();
    expect(await auth.authenticate(ev({ cookie: `${auth.SESSION_COOKIE}=forged` }), 'login')).toBeNull();
    expect(auth.destroySession(s.id)).toBe(true);
    expect(await auth.authenticate(ev({ cookie }), 'login')).toBeNull();
  });

  it('builds the cookie with the required attributes', () => {
    const c = auth.sessionCookie('abc', 60, false);
    expect(c).toContain('hooked_session=abc');
    expect(c).toContain('HttpOnly');
    expect(c).toContain('SameSite=Strict');
    expect(c).toContain('Path=/');
    expect(c).not.toContain('Secure');
    expect(auth.sessionCookie('abc', 60, true)).toContain('; Secure');
    expect(auth.requestIsHttps(ev({ 'x-forwarded-proto': 'https' }))).toBe(true);
    expect(auth.requestIsHttps(ev({}, 'https://h.example/api/x'))).toBe(true);
    expect(auth.requestIsHttps(ev({}))).toBe(false);
  });
});

describe('device tokens', () => {
  it('create returns the clear token once; only its hash is stored', async () => {
    const t = auth.createDeviceToken({ name: 'phone', scopes: ['drive'] });
    expect(t.token).toMatch(/^hkd_/);
    expect(t.scopes).toEqual(['read', 'drive']);
    expect(t.hash).toBeUndefined();
    expect(fs.readFileSync(auth.AUTH_FILE, 'utf8')).not.toContain(t.token);
    const listed = auth.listDeviceTokens().find((x) => x.id === t.id);
    expect(listed).toMatchObject({ name: 'phone', kind: 'device' });
    expect(listed.token).toBeUndefined();
    expect(listed.hash).toBeUndefined();

    const p = await auth.authenticate(ev({ authorization: 'Bearer ' + t.token }), 'tokens');
    expect(p).toMatchObject({ kind: 'device', id: t.id, scopes: ['read', 'drive'], via: 'bearer' });
    expect(auth.listDeviceTokens().find((x) => x.id === t.id).lastUsedAt).toBeGreaterThan(0);

    expect(auth.revokeDeviceToken(t.id)).toBe(true);
    expect(auth.revokeDeviceToken(t.id)).toBe(false);
    expect(await auth.authenticate(ev({ authorization: 'Bearer ' + t.token }), 'tokens')).toBeNull();
  });

  it('drops unknown scopes and defaults to read', () => {
    expect(auth.createDeviceToken({ name: 'x', scopes: ['admin', 'bogus'] }).scopes).toEqual(['read']);
    expect(auth.createDeviceToken({}).scopes).toEqual(['read']);
  });

  it('a bad bearer is not rescued by a valid cookie', async () => {
    const s = auth.createSession();
    const headers = { authorization: 'Bearer nope', cookie: `${auth.SESSION_COOKIE}=${s.id}` };
    expect(await auth.authenticate(ev(headers), 'login')).toBeNull();
  });

  it('the internal token is stable within the process and drives', async () => {
    const tok = auth.internalToken();
    expect(auth.internalToken()).toBe(tok);
    expect(fs.readFileSync(auth.AUTH_FILE, 'utf8')).not.toContain(tok);
    const p = await auth.authenticate(ev({ authorization: 'Bearer ' + tok }), 'tokens');
    expect(p).toMatchObject({ kind: 'device', id: 'internal', via: 'bearer' });
    expect(auth.hasScope(p, 'drive')).toBe(true);
  });
});

describe('pluggable verifiers', () => {
  beforeEach(() => { auth.unregisterTokenVerifier('hub'); auth.unregisterTokenVerifier('broken'); });

  it('a registered verifier authenticates its own tokens', async () => {
    auth.registerTokenVerifier('hub', (token) => (token === NODE_SECRET ? { kind: 'node', id: 'laptop', scopes: ['read'] } : null));
    expect(await auth.authenticate(ev({ authorization: `Bearer ${NODE_SECRET}` }), 'tokens')).toMatchObject({ kind: 'node', id: 'laptop', via: 'bearer' });
    expect(await auth.authenticate(ev({ authorization: 'Bearer other' }), 'tokens')).toBeNull();
    auth.unregisterTokenVerifier('hub');
    expect(await auth.authenticate(ev({ authorization: `Bearer ${NODE_SECRET}` }), 'tokens')).toBeNull();
  });

  it('async verifiers work, and the event is passed along', async () => {
    let seen = null;
    auth.registerTokenVerifier('hub', async (token, event) => { seen = event; return token === 'a' ? { kind: 'node', id: 'n', scopes: [] } : null; });
    const e = ev({ authorization: 'Bearer a' });
    expect(await auth.authenticate(e, 'login')).toMatchObject({ kind: 'node' });
    expect(seen).toBe(e);
  });

  it('a throwing or malformed verifier denies', async () => {
    auth.registerTokenVerifier('broken', () => { throw new Error('boom'); });
    auth.registerTokenVerifier('hub', () => ({ kind: 'god', id: 1, scopes: [] }));
    expect(await auth.authenticate(ev({ authorization: 'Bearer x' }), 'tokens')).toBeNull();
  });

  it('rejects bad registrations', () => {
    expect(() => auth.registerTokenVerifier('', () => null)).toThrow();
    expect(() => auth.registerTokenVerifier('x', null)).toThrow();
  });
});

describe('guardDecision', () => {
  const user = { kind: 'user', id: 'owner', scopes: ['read', 'drive', 'admin'], via: 'cookie' };
  const reader = { kind: 'device', id: 'd', scopes: ['read'], via: 'bearer' };
  const driver = { kind: 'device', id: 'd', scopes: ['read', 'drive'], via: 'bearer' };
  const g = (o) => auth.guardDecision({ host: 'localhost:4123', ...o });

  it('off lets everything through', () => {
    expect(g({ mode: 'off', pathname: '/api/launch', method: 'POST' })).toEqual({ allow: true });
    expect(g({ mode: 'off', pathname: '/' })).toEqual({ allow: true });
  });

  it('tokens: API needs a principal, pages are served', () => {
    expect(g({ mode: 'tokens', pathname: '/api/sessions' })).toMatchObject({ allow: false, status: 401 });
    expect(g({ mode: 'tokens', pathname: '/api' })).toMatchObject({ allow: false, status: 401 });
    expect(g({ mode: 'tokens', pathname: '/api/sessions', principal: reader })).toEqual({ allow: true });
    expect(g({ mode: 'tokens', pathname: '/settings' })).toEqual({ allow: true });
  });

  it('login: pages redirect to /login with next, API answers 401', () => {
    expect(g({ mode: 'login', pathname: '/' })).toEqual({ allow: false, status: 303, redirect: '/login' });
    expect(g({ mode: 'login', pathname: '/session/abc', search: '?x=1' })).toEqual({ allow: false, status: 303, redirect: '/login?next=' + encodeURIComponent('/session/abc?x=1') });
    expect(g({ mode: 'login', pathname: '/api/sessions' })).toMatchObject({ allow: false, status: 401 });
    expect(g({ mode: 'login', pathname: '/settings', principal: user })).toEqual({ allow: true });
  });

  it('exempts the login page, the login endpoint and static files only', () => {
    for (const p of ['/login', '/api/auth/login', '/_app/immutable/x.js', '/fonts/a.woff2', '/icon-192.png', '/manifest.webmanifest', '/service-worker.js']) {
      expect(g({ mode: 'login', pathname: p, method: 'POST' })).toEqual({ allow: true });
    }
    for (const p of ['/api/auth/session', '/api/auth/logout', '/api/auth/tokens', '/api/auth/password', '/api/settings']) {
      expect(g({ mode: 'login', pathname: p })).toMatchObject({ allow: false, status: 401 });
    }
  });

  it('CSRF: cookie writes need a matching Origin or Referer; bearer writes skip it', () => {
    const post = { mode: 'login', pathname: '/api/launch', method: 'POST', principal: user };
    expect(g({ ...post, origin: 'http://localhost:4123' })).toEqual({ allow: true });
    expect(g({ ...post, referer: 'http://localhost:4123/settings' })).toEqual({ allow: true });
    expect(g({ ...post })).toMatchObject({ allow: false, status: 403 });
    expect(g({ ...post, origin: 'https://evil.example' })).toMatchObject({ allow: false, status: 403 });
    expect(g({ ...post, origin: 'null' })).toMatchObject({ allow: false, status: 403 });
    // behind a proxy: the forwarded host counts
    expect(g({ ...post, host: '127.0.0.1:4123', forwardedHost: 'hooked.example.org', origin: 'https://hooked.example.org' })).toEqual({ allow: true });
    // GET is never CSRF-checked
    expect(g({ ...post, method: 'GET' })).toEqual({ allow: true });
    // bearer: no Origin needed
    expect(g({ ...post, principal: driver })).toEqual({ allow: true });
  });

  it('read-only tokens cannot write', () => {
    expect(g({ mode: 'tokens', pathname: '/api/launch', method: 'POST', principal: reader })).toMatchObject({ allow: false, status: 403 });
    expect(g({ mode: 'tokens', pathname: '/api/sessions', method: 'GET', principal: reader })).toEqual({ allow: true });
    expect(g({ mode: 'tokens', pathname: '/api/launch', method: 'POST', principal: driver })).toEqual({ allow: true });
  });

  it('node credentials open the tunnel, writes included, and nothing else', () => {
    const node = { kind: 'node', id: 'laptop-1', scopes: ['node'], via: 'bearer' };
    for (const mode of ['tokens', 'login']) {
      expect(g({ mode, pathname: '/api/hub/tunnel', principal: node })).toEqual({ allow: true });
      expect(g({ mode, pathname: '/api/hub/tunnel/abc', method: 'POST', principal: node })).toEqual({ allow: true });
      expect(g({ mode, pathname: '/api/hub/tunnel/abc/chunk', method: 'POST', principal: node })).toEqual({ allow: true });
      expect(g({ mode, pathname: '/api/hub/tunnelx', principal: node })).toMatchObject({ allow: false, status: 403 });
      expect(g({ mode, pathname: '/api/sessions', principal: node })).toMatchObject({ allow: false, status: 403 });
      expect(g({ mode, pathname: '/api/launch', method: 'POST', principal: node })).toMatchObject({ allow: false, status: 403 });
    }
  });
});

describe('credential management access', () => {
  const user = { kind: 'user', id: 'owner', scopes: ['admin'] };
  const dev = { kind: 'device', id: 'd', scopes: ['read', 'drive'] };
  it('owner always; loopback only while auth is off; never a device', () => {
    expect(auth.canManageCredentials({ mode: 'login', principal: user, clientAddress: '10.0.0.5' })).toBe(true);
    expect(auth.canManageCredentials({ mode: 'off', principal: null, clientAddress: '127.0.0.1' })).toBe(true);
    expect(auth.canManageCredentials({ mode: 'off', principal: null, clientAddress: '::ffff:127.0.0.1' })).toBe(true);
    expect(auth.canManageCredentials({ mode: 'off', principal: null, clientAddress: '192.168.1.4' })).toBe(false);
    expect(auth.canManageCredentials({ mode: 'login', principal: null, clientAddress: '127.0.0.1' })).toBe(false);
    expect(auth.canManageCredentials({ mode: 'tokens', principal: dev, clientAddress: '127.0.0.1' })).toBe(false);
  });
});

describe('login rate limit', () => {
  it('blocks an IP after repeated failures, others unaffected, success resets', () => {
    const ip = '203.0.113.9';
    for (let i = 0; i < 10; i++) { expect(auth.loginAllowed(ip).allowed).toBe(true); auth.noteLoginFailure(ip); }
    const g = auth.loginAllowed(ip);
    expect(g.allowed).toBe(false);
    expect(g.retryAfter).toBeGreaterThan(0);
    expect(auth.loginAllowed('203.0.113.10').allowed).toBe(true);
    auth.noteLoginSuccess(ip);
    expect(auth.loginAllowed(ip).allowed).toBe(true);
  });
});

describe('exposure warning', () => {
  it('warns on a non-loopback host with auth off only', () => {
    expect(auth.exposureWarning('0.0.0.0', 'off')).toMatch(/WARNING/);
    expect(auth.exposureWarning('192.168.1.2', 'off')).toMatch(/WARNING/);
    expect(auth.exposureWarning('0.0.0.0', 'login')).toBeNull();
    expect(auth.exposureWarning('127.0.0.1', 'off')).toBeNull();
    expect(auth.exposureWarning('::1', 'off')).toBeNull();
    expect(auth.exposureWarning('localhost', 'off')).toBeNull();
    expect(auth.exposureWarning(undefined, 'off')).toBeNull();
  });
});

describe('accessControl feature flag', () => {
  it('is on with the flag, or whenever auth is on (a flag never silently drops a protection)', () => {
    expect(auth.accessControlOn({ featureFlags: {}, auth: 'off' })).toBe(false);
    expect(auth.accessControlOn({ featureFlags: { accessControl: true }, auth: 'off' })).toBe(true);
    expect(auth.accessControlOn({ featureFlags: {}, auth: 'login' })).toBe(true);
    expect(auth.accessControlOn({ featureFlags: { accessControl: false }, auth: 'tokens' })).toBe(true);
    expect(auth.accessControlOn({})).toBe(false);
  });

  it('closes /login and /api/auth/* only', () => {
    for (const p of ['/login', '/api/auth', '/api/auth/login', '/api/auth/tokens']) expect(auth.isAccessControlPath(p)).toBe(true);
    for (const p of ['/', '/api/sessions', '/api/authx', '/loginx', '/api/hub/enroll']) expect(auth.isAccessControlPath(p)).toBe(false);
  });
});

describe('who may change authentication', () => {
  const ev = (addr, headers = {}) => ({ getClientAddress: () => addr, request: new Request('http://h/api/settings', { headers }) });
  const owner = { kind: 'user', id: 'owner', scopes: ['read', 'drive', 'admin'] };
  const device = { kind: 'device', id: 'd1', scopes: ['read', 'drive'] };
  const reader = { kind: 'device', id: 'd2', scopes: ['read'] };
  const internal = { kind: 'device', id: 'internal', scopes: ['read', 'drive'] };
  const node = { kind: 'node', id: 'n', scopes: ['node'] };

  it('anyone while auth is off (the API is open anyway)', () => {
    expect(auth.canChangeAuth({ mode: 'off', principal: null, event: ev('10.0.0.5') })).toBe(true);
  });

  it('with auth on: the owner, or a drive device token from this machine without a proxy', () => {
    expect(auth.canChangeAuth({ mode: 'login', principal: owner, event: ev('10.0.0.5') })).toBe(true);
    expect(auth.canChangeAuth({ mode: 'tokens', principal: device, event: ev('127.0.0.1') })).toBe(true);
    expect(auth.canChangeAuth({ mode: 'tokens', principal: device, event: ev('10.0.0.5') })).toBe(false);
    expect(auth.canChangeAuth({ mode: 'tokens', principal: device, event: ev('127.0.0.1', { 'x-forwarded-for': '1.2.3.4' }) })).toBe(false);
    expect(auth.canChangeAuth({ mode: 'tokens', principal: reader, event: ev('127.0.0.1') })).toBe(false);
  });

  it("never hooked's internal token (every driven session holds it), a node, or nobody", () => {
    for (const p of [internal, node, null]) {
      expect(auth.canChangeAuth({ mode: 'tokens', principal: p, event: ev('127.0.0.1') })).toBe(false);
    }
  });
});

describe('login rate-limit key', () => {
  const ev = (addr, headers = {}) => ({ getClientAddress: () => addr, request: new Request('http://h/api/auth/login', { headers }) });
  it('is the caller, or behind a same-host proxy the client it forwards for (the entry the proxy wrote)', () => {
    expect(auth.rateKeyOf(ev('10.0.0.5'))).toBe('10.0.0.5');
    expect(auth.rateKeyOf(ev('10.0.0.5', { 'x-forwarded-for': '6.6.6.6' }))).toBe('10.0.0.5');
    expect(auth.rateKeyOf(ev('127.0.0.1'))).toBe('127.0.0.1');
    // X-Real-IP is never believed: a proxy that does not overwrite it lets a client rotate keys.
    expect(auth.rateKeyOf(ev('127.0.0.1', { 'x-real-ip': '5.5.5.5' }))).toBe('127.0.0.1');
    expect(auth.rateKeyOf(ev('127.0.0.1', { 'x-forwarded-for': 'spoofed, 7.7.7.7' }))).toBe('fwd:7.7.7.7');
    // An ingress pod: trusted only once its range is listed (the Helm chart does it).
    const ingress = ev('10.42.0.7', { 'x-forwarded-for': '8.8.8.8' });
    expect(auth.rateKeyOf(ingress, {})).toBe('10.42.0.7');
    expect(auth.rateKeyOf(ingress, { HOOKED_TRUSTED_PROXIES: '10.0.0.0/8, fc00::/7' })).toBe('fwd:8.8.8.8');
    expect(auth.rateKeyOf(ev('fd00::5', { 'x-forwarded-for': '9.9.9.9' }), { HOOKED_TRUSTED_PROXIES: 'fc00::/7' })).toBe('fwd:9.9.9.9');
    expect(auth.rateKeyOf(ev('11.0.0.1', { 'x-forwarded-for': '9.9.9.9' }), { HOOKED_TRUSTED_PROXIES: '10.0.0.0/8' })).toBe('11.0.0.1');
    expect(auth.inRange('::ffff:10.1.2.3', '10.0.0.0/8')).toBe(true);
    expect(auth.inRange('192.168.1.1', '192.168.1.1')).toBe(true);
    expect(auth.inRange('nope', '10.0.0.0/8')).toBe(false);
  });
});

describe('guardPath (/n/<node>/api/… guarded as the API it proxies)', () => {
  it('maps the per-machine API, and nothing else', () => {
    expect(auth.guardPath('/n/laptop/api/settings')).toBe('/api/settings');
    expect(auth.guardPath('/n/laptop/api')).toBe('/api');
    expect(auth.guardPath('/n/laptop/api/hub/tunnel')).toBe('/api/hub/tunnel');
    expect(auth.guardPath('/n/laptop/apix')).toBe('/n/laptop/apix');
    expect(auth.guardPath('/n/a/b/api/x')).toBe('/n/a/b/api/x');
    expect(auth.guardPath('/api/sessions')).toBe('/api/sessions');
  });
  it('so a read-only token cannot write through it, and a node token gets nothing', () => {
    const read = { kind: 'device', id: 'r', scopes: ['read'], via: 'bearer' };
    expect(auth.guardDecision({ mode: 'tokens', method: 'POST', pathname: auth.guardPath('/n/laptop/api/launch'), principal: read })).toMatchObject({ allow: false, status: 403 });
    const node = { kind: 'node', id: 'laptop', scopes: ['node'] };
    expect(auth.guardDecision({ mode: 'tokens', method: 'GET', pathname: auth.guardPath('/n/x/api/sessions'), principal: node })).toMatchObject({ allow: false });
  });
});


describe('routedPath (the guard decides on the path the router uses)', () => {
  it('decodes percent-escapes like SvelteKit, keeps %25 and reserved escapes', () => {
    expect(auth.routedPath('/%61pi/launch')).toBe('/api/launch');
    expect(auth.routedPath('/n/x/%61pi/settings')).toBe('/n/x/api/settings');
    expect(auth.routedPath('/%2561pi/launch')).toBe('/%2561pi/launch');
    expect(auth.routedPath('/api%2Flaunch')).toBe('/api%2Flaunch');
    expect(auth.routedPath('/%E0%A4%A')).toBe(null);
  });
  it('so an encoded API path is guarded as the API', () => {
    const g = (raw, o = {}) => auth.guardDecision({ mode: 'tokens', method: 'POST', host: 'localhost:4123', pathname: auth.guardPath(auth.routedPath(raw)), ...o });
    expect(g('/%61pi/launch')).toMatchObject({ allow: false, status: 401 });
    expect(g('/n/x/%61pi/launch')).toMatchObject({ allow: false, status: 401 });
    expect(g('/api%2Flaunch')).toMatchObject({ allow: false, status: 401 });
    const read = { kind: 'device', id: 'r', scopes: ['read'], via: 'bearer' };
    expect(g('/%61pi/reply', { principal: read })).toMatchObject({ allow: false, status: 403 });
    const node = { kind: 'node', id: 'laptop', scopes: ['node'] };
    expect(g('/%61pi/launch', { principal: node })).toMatchObject({ allow: false, status: 403 });
  });
});
