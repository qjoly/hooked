/*
 * server/proxyAuth.js — the reverse proxy's signed identity: JWT checks (signature, alg, iss, aud,
 * exp, nbf, group), then its place in server/auth.js (authenticate, the Origin check of writes).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, sign, createHmac } from 'node:crypto';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-proxy-auth-'));
process.env.HOOKED_DATA_DIR = TMP;

const ISS = 'https://auth.example.com/application/o/hooked/';
const AUD = 'hooked';
const now = () => Math.floor(Date.now() / 1000);

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(claims, { alg = 'RS256', key = rsa.privateKey } = {}) {
  const head = `${b64({ alg, typ: 'JWT' })}.${b64(claims)}`;
  let sig;
  if (alg === 'HS256') sig = createHmac('sha256', 'secret').update(head).digest();
  else if (alg === 'none') sig = Buffer.alloc(0);
  else sig = sign(alg.startsWith('ES') ? 'sha256' : 'sha256', Buffer.from(head), alg.startsWith('ES') ? { key, dsaEncoding: 'ieee-p1363' } : key);
  return `${head}.${sig.toString('base64url') || 'x'}`;
}
const good = (extra = {}) => ({ iss: ISS, aud: AUD, sub: 'u1', preferred_username: 'max', exp: now() + 300, groups: ['weebo_admin'], ...extra });

let proxy, auth, settings;
beforeAll(async () => {
  proxy = await import('../server/proxyAuth.js');
  auth = await import('../server/auth.js');
  settings = await import('../server/settings.js');
});
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

describe('verifyJwt', () => {
  const opts = (o = {}) => ({ key: rsa.publicKey, issuer: ISS, audience: AUD, ...o });

  it('accepts a token signed by the key, for the issuer and audience', () => {
    expect(proxy.verifyJwt(jwt(good()), opts())).toMatchObject({ sub: 'u1' });
    expect(proxy.verifyJwt(jwt(good({ aud: ['other', AUD] })), opts())).toMatchObject({ sub: 'u1' });
    expect(proxy.verifyJwt(jwt(good(), { alg: 'ES256', key: ec.privateKey }), opts({ key: ec.publicKey }))).toMatchObject({ sub: 'u1' });
  });

  it('refuses another key, a tampered payload, HS256 and none', () => {
    expect(proxy.verifyJwt(jwt(good(), { key: other.privateKey }), opts())).toBeNull();
    const [h, , s] = jwt(good()).split('.');
    expect(proxy.verifyJwt(`${h}.${b64(good({ sub: 'evil' }))}.${s}`, opts())).toBeNull();
    expect(proxy.verifyJwt(jwt(good(), { alg: 'HS256' }), opts())).toBeNull();
    expect(proxy.verifyJwt(jwt(good(), { alg: 'none' }), opts())).toBeNull();
    // An EC signature against an RSA key: the alg must match the key type.
    expect(proxy.verifyJwt(jwt(good(), { alg: 'ES256', key: ec.privateKey }), opts())).toBeNull();
  });

  it('checks iss, aud, exp, nbf and the group', () => {
    expect(proxy.verifyJwt(jwt(good({ iss: 'https://evil/' })), opts())).toBeNull();
    expect(proxy.verifyJwt(jwt(good({ aud: 'other-app' })), opts())).toBeNull();
    expect(proxy.verifyJwt(jwt(good({ exp: now() - 120 })), opts())).toBeNull();
    expect(proxy.verifyJwt(jwt(good({ exp: undefined })), opts())).toBeNull();
    expect(proxy.verifyJwt(jwt(good({ nbf: now() + 600 })), opts())).toBeNull();
    expect(proxy.verifyJwt(jwt(good()), opts({ group: 'weebo_admin' }))).not.toBeNull();
    expect(proxy.verifyJwt(jwt(good({ groups: ['weebo_user'] })), opts({ group: 'weebo_admin' }))).toBeNull();
  });

  it('refuses garbage and a missing configuration', () => {
    for (const t of ['', 'a.b', 'a.b.c.d', 'é.é.é', null, 'x'.repeat(20000)]) expect(proxy.verifyJwt(t, opts())).toBeNull();
    expect(proxy.verifyJwt(jwt(good()), opts({ key: null }))).toBeNull();
    expect(proxy.verifyJwt(jwt(good()), opts({ issuer: '' }))).toBeNull();
    expect(proxy.verifyJwt(jwt(good()), opts({ audience: '' }))).toBeNull();
  });
});

describe('authenticate with proxy auth', () => {
  const KEY_FILE = path.join(TMP, 'signing.pem');
  const ENV = ['HOOKED_PROXY_AUTH_KEY_FILE', 'HOOKED_PROXY_AUTH_ISSUER', 'HOOKED_PROXY_AUTH_AUDIENCE', 'HOOKED_PROXY_AUTH_HEADER', 'HOOKED_PROXY_AUTH_GROUP'];
  const ev = (headers = {}) => {
    const url = 'http://localhost:4123/api/sessions';
    return { url: new URL(url), request: new Request(url, { headers }), getClientAddress: () => '10.0.0.5' };
  };
  const flag = (proxyAuth) => settings.writeSettings({ featureFlags: { ...settings.readSettings().featureFlags, proxyAuth } });
  const configure = () => {
    fs.writeFileSync(KEY_FILE, rsa.publicKey.export({ type: 'spki', format: 'pem' }));
    process.env.HOOKED_PROXY_AUTH_KEY_FILE = KEY_FILE;
    process.env.HOOKED_PROXY_AUTH_ISSUER = ISS;
    process.env.HOOKED_PROXY_AUTH_AUDIENCE = AUD;
  };
  const on = () => { configure(); flag(true); };
  afterEach(() => { for (const k of ENV) delete process.env[k]; flag(false); });

  it('is off without a key file: the header proves nothing', async () => {
    expect(await auth.authenticate(ev({ 'x-auth-request-access-token': jwt(good()) }), 'login')).toBeNull();
  });

  it('is off while the proxyAuth feature flag is off, even fully configured', async () => {
    configure();
    flag(false);
    expect(await auth.authenticate(ev({ 'x-auth-request-access-token': jwt(good()) }), 'login')).toBeNull();
    flag(true);
    expect(await auth.authenticate(ev({ 'x-auth-request-access-token': jwt(good()) }), 'login')).toMatchObject({ via: 'proxy' });
  });

  it('is off with the flag on but no key file', async () => {
    flag(true);
    expect(await auth.authenticate(ev({ 'x-auth-request-access-token': jwt(good()) }), 'login')).toBeNull();
  });

  it('makes the holder of a valid token the owner, in login mode', async () => {
    on();
    const p = await auth.authenticate(ev({ 'x-auth-request-access-token': jwt(good()) }), 'login');
    expect(p).toMatchObject({ kind: 'user', id: 'owner', name: 'max', via: 'proxy' });
    expect(p.scopes).toEqual(expect.arrayContaining(['read', 'drive', 'admin']));
    expect(auth.canManageCredentials({ mode: 'login', principal: p, clientAddress: '10.0.0.5' })).toBe(true);
  });

  it('falls back to hooked\'s own login when the token is missing, forged or for another key', async () => {
    on();
    expect(await auth.authenticate(ev({}), 'login')).toBeNull();
    expect(await auth.authenticate(ev({ 'x-auth-request-access-token': jwt(good(), { key: other.privateKey }) }), 'login')).toBeNull();
    expect(await auth.authenticate(ev({ 'x-auth-request-access-token': 'forged' }), 'login')).toBeNull();
    expect(auth.guardDecision({ mode: 'login', pathname: '/', principal: null })).toMatchObject({ status: 303, redirect: '/login' });
  });

  it('is ignored in tokens mode, and a bearer token still wins', async () => {
    on();
    expect(await auth.authenticate(ev({ 'x-auth-request-access-token': jwt(good()) }), 'tokens')).toBeNull();
    expect(await auth.authenticate(ev({ authorization: 'Bearer nope', 'x-auth-request-access-token': jwt(good()) }), 'login')).toBeNull();
  });

  it('reads the header and the group from the environment', async () => {
    on();
    process.env.HOOKED_PROXY_AUTH_HEADER = 'X-Id-Token';
    process.env.HOOKED_PROXY_AUTH_GROUP = 'weebo_admin';
    expect(await auth.authenticate(ev({ 'x-id-token': jwt(good()) }), 'login')).toMatchObject({ via: 'proxy' });
    expect(await auth.authenticate(ev({ 'x-id-token': jwt(good({ groups: [] })) }), 'login')).toBeNull();
  });

  it('holds proxy-authenticated writes to the same Origin check as cookies', () => {
    const principal = { kind: 'user', id: 'owner', scopes: ['read', 'drive', 'admin'], via: 'proxy' };
    const base = { mode: 'login', method: 'POST', pathname: '/api/launch', principal, host: 'hooked.example.com' };
    expect(auth.guardDecision({ ...base, origin: 'https://evil.example.com' })).toMatchObject({ allow: false, status: 403 });
    expect(auth.guardDecision({ ...base })).toMatchObject({ allow: false, status: 403 });
    expect(auth.guardDecision({ ...base, origin: 'https://hooked.example.com' })).toEqual({ allow: true });
  });
});
