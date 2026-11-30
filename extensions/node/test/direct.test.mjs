/*
 * Direct mode on the node (optional): hub.json's direct config, the hub verifier and the rules it
 * holds the hub to (filter.js through the principal's `check`), guardDecision's check hook, and
 * `hub-join --direct` against stub servers.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { createHubVerifier } from '../server/direct.js';
import { resolveHubConfig } from '../server/config.js';
// Test credentials are generated per run: no literal in the repo looks like a secret.
const NODE_TOKEN = 'hkn_' + randomBytes(9).toString('base64url');
import { runJoin, runStatus, directUrlProblem } from '../lib/enroll.js';
import { guardDecision } from '../../../server/auth.js';
const { installNodeContext } = await import('./context.mjs');
const CTX = await installNodeContext();

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const HUB_TOKEN = 'hkh_' + 'z'.repeat(43);
const ALLOW_OFF = { terminal: false, runCommand: false, launch: false, bypassPermissions: false };

const event = (method = 'GET', body) => {
  const init = { method, headers: { authorization: `Bearer ${HUB_TOKEN}` } };
  if (body !== undefined) { init.body = body; init.headers['content-type'] = 'application/json'; }
  return { request: new Request('http://node.test/api/x', init), url: new URL('http://node.test/api/x') };
};

describe('hub.json in direct mode', () => {
  const file = { nodeId: 'srv', hubUrl: 'https://hub.example/', tokenFile: '/nonexistent', mode: 'direct', tunnel: false, hubTokenHash: sha256(HUB_TOKEN), allow: { terminal: true } };

  it('resolves to a direct config (no token file needed: nothing is dialled)', () => {
    expect(resolveHubConfig({ file, env: {} })).toEqual({ direct: {
      nodeId: 'srv', hubUrl: 'https://hub.example', hubTokenHash: sha256(HUB_TOKEN), allow: { ...ALLOW_OFF, terminal: true },
    } });
    expect(resolveHubConfig({ file: { ...file, mode: undefined }, env: {} }).direct).toBeTruthy(); // tunnel: false alone
  });

  it('stays idle without a hubTokenHash, and a tunnel config is unchanged', () => {
    expect(resolveHubConfig({ file: { ...file, hubTokenHash: undefined }, env: {} }).idle).toMatch(/direct/);
    expect(resolveHubConfig({ file: { nodeId: 'srv', hubUrl: 'https://hub.example', token: 'hkn_x' }, env: {} }).config.mode).toBe('tunnel');
    expect(resolveHubConfig({ file, env: { HOOKED_NODE_MODE: 'tunnel' } }).error).toMatch(/token file/);
  });
});

describe('the hub verifier and its rules', () => {
  const cfg = (allow = {}) => ({ hubUrl: 'https://hub.example', hubTokenHash: sha256(HUB_TOKEN), allow: { ...ALLOW_OFF, ...allow } });

  it('recognises the hub token only, and makes it a hub principal', async () => {
    let calls = 0;
    const v = createHubVerifier(cfg(), { onCall: () => { calls++; } });
    expect(await v('hkh_other', event())).toBeNull();
    expect(await v('', event())).toBeNull();
    const p = await v(HUB_TOKEN, event());
    expect(p).toMatchObject({ kind: 'hub', id: 'https://hub.example', scopes: ['read', 'drive'] });
    expect(typeof p.check).toBe('function');
    expect(calls).toBe(1);
  });

  it('applies the tunnel rules: /api only, no auth/tunnel paths, allow.*, writes need the node\'s drive flag', async () => {
    let drive = false;
    const p = await createHubVerifier(cfg(), { driveOn: () => drive })(HUB_TOKEN, event());
    expect(p.check('GET', '/api/sessions')).toBeNull();
    expect(p.check('GET', '/api/node/info')).toBeNull();
    expect(p.check('GET', '/')).toMatchObject({ status: 403 });
    expect(p.check('GET', '/api/auth/tokens')).toMatchObject({ status: 403 });
    expect(p.check('GET', '/api/hub/tunnel')).toMatchObject({ status: 403 });
    expect(p.check('GET', '/api/terminal')).toMatchObject({ status: 403, error: expect.stringMatching(/terminal/) });
    expect(p.check('GET', '/api/terminal-ws')).toMatchObject({ status: 403 });
    expect(p.check('POST', '/api/sessions/x/message')).toMatchObject({ status: 403, error: expect.stringMatching(/multiMachineDrive/) });
    drive = true; // read on every request
    expect(p.check('POST', '/api/sessions/x/message')).toBeNull();
    expect(p.check('POST', '/api/launch')).toMatchObject({ status: 403, error: expect.stringMatching(/launch/) });
  });

  it('opens the terminal when allowed', async () => {
    const p = await createHubVerifier(cfg({ terminal: true }))(HUB_TOKEN, event());
    expect(p.check('GET', '/api/terminal')).toBeNull();
  });

  it('refuses a write body asking for bypassPermissions unless allowed, and leaves the body readable', async () => {
    const body = JSON.stringify({ permissionMode: 'bypassPermissions' });
    const e = event('POST', body);
    const p = await createHubVerifier(cfg(), { driveOn: () => true })(HUB_TOKEN, e);
    expect(p.check('POST', '/api/sessions')).toMatchObject({ status: 403, error: expect.stringMatching(/bypassPermissions/) });
    expect(await e.request.text()).toBe(body); // the route still reads it
    const ok = await createHubVerifier(cfg({ bypassPermissions: true }), { driveOn: () => true })(HUB_TOKEN, event('POST', body));
    expect(ok.check('POST', '/api/sessions')).toBeNull();
    const plain = await createHubVerifier(cfg(), { driveOn: () => true })(HUB_TOKEN, event('POST', '{"permissionMode":"default"}'));
    expect(plain.check('POST', '/api/sessions')).toBeNull();
  });

  it('checks every write body, even with bypass allowed: no Claude upgrade through /api/claude', async () => {
    const at = (pathname, body) => ({
      request: new Request(`http://node.test${pathname}`, { method: 'POST', headers: { authorization: `Bearer ${HUB_TOKEN}`, 'content-type': 'application/json' }, body }),
      url: new URL(`http://node.test${pathname}`),
    });
    const all = cfg({ bypassPermissions: true, terminal: true, runCommand: true, launch: true });
    const upgrade = await createHubVerifier(all, { driveOn: () => true })(HUB_TOKEN, at('/api/claude', '{"action":"upgrade"}'));
    expect(upgrade.check('POST', '/api/claude')).toMatchObject({ status: 403, error: expect.stringMatching(/restart or move/) });
    const restart = await createHubVerifier(all, { driveOn: () => true })(HUB_TOKEN, at('/api/claude', '{"action":"restart","id":"s"}'));
    expect(restart.check('POST', '/api/claude')).toBeNull();
  });
});

describe('guardDecision: a principal\'s own check', () => {
  const refuseWrites = { kind: 'hub', id: 'h', scopes: ['read', 'drive'], via: 'bearer', check: (m) => (m === 'GET' ? null : { status: 403, error: 'no writes' }) };

  it('refuses with the check\'s answer, after authentication, in every mode', () => {
    expect(guardDecision({ mode: 'tokens', method: 'GET', pathname: '/api/sessions', principal: refuseWrites })).toEqual({ allow: true });
    expect(guardDecision({ mode: 'tokens', method: 'POST', pathname: '/api/sessions', principal: refuseWrites })).toEqual({ allow: false, status: 403, error: 'no writes' });
    expect(guardDecision({ mode: 'login', method: 'DELETE', pathname: '/api/x', principal: refuseWrites })).toMatchObject({ allow: false, status: 403 });
    expect(guardDecision({ mode: 'off', method: 'POST', pathname: '/api/x', principal: refuseWrites })).toMatchObject({ allow: false, status: 403 });
  });

  it('a throwing check refuses; no check changes nothing', () => {
    const broken = { ...refuseWrites, check: () => { throw new Error('x'); } };
    expect(guardDecision({ mode: 'tokens', pathname: '/api/x', principal: broken })).toMatchObject({ allow: false, status: 403 });
    const device = { kind: 'device', id: 'd', scopes: ['read', 'drive'], via: 'bearer' };
    expect(guardDecision({ mode: 'tokens', method: 'POST', pathname: '/api/x', principal: device })).toEqual({ allow: true });
    expect(guardDecision({ mode: 'tokens', pathname: '/api/x' })).toMatchObject({ allow: false, status: 401 });
  });
});

// ─── hub-join --direct ───────────────────────────────────────────────────────────────────────

async function stub(routes) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch (_) { body = raw; }
      calls.push({ method: req.method, url: req.url, headers: req.headers, body });
      const h = routes[`${req.method} ${req.url}`];
      const [status, payload] = h ? h(req, body) : [404, { error: 'not found' }];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((r) => server.close(r)) };
}

describe('hub-join --direct', () => {
  let dir, env, out, servers;
  const io = () => ({ env, out: (s) => out.push(s), err: (s) => out.push(s), hostname: 'srv', pollTimeoutMs: 1000, pollIntervalMs: 50 });
  const lines = () => out.join('\n');
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-direct-join-'));
    env = { HOOKED_DATA_DIR: dir, HOOKED_PORT: '9' };
    out = [];
    servers = [];
  });
  afterEach(async () => {
    await Promise.all(servers.map((s) => s.close()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const serve = async (routes) => { const s = await stub(routes); servers.push(s); return s; };
  const hubRoutes = { 'POST /api/hub/enroll': (req, body) => [200, { ok: true, nodeId: body.nodeId, token: NODE_TOKEN, mode: body.mode }] };

  it('checks the URL rule', () => {
    expect(directUrlProblem('https://srv.example:4123')).toBeNull();
    expect(directUrlProblem('http://localhost:4181')).toBeNull();
    expect(directUrlProblem('http://192.168.0.2:4123')).toMatch(/plain http/);
  });

  it('refuses while the local auth is off, before spending the code', async () => {
    const hub = await serve(hubRoutes);
    expect(await runJoin([hub.url, '--code', 'ABCD-EFGH', '--direct', 'https://srv.example'], io())).toBe(1);
    expect(lines()).toMatch(/authentication is off/);
    expect(hub.calls).toHaveLength(0);
    expect(fs.existsSync(path.join(dir, 'hub.json'))).toBe(false);
  });

  it('refuses a plain-http LAN URL', async () => {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ auth: 'tokens' }));
    expect(await runJoin(['https://hub.example', '--code', 'ABCD-EFGH', '--direct', 'http://10.0.0.5:4123'], io())).toBe(2);
    expect(lines()).toMatch(/plain http/);
  });

  it('enrols in direct mode: sends the hub token, keeps only its hash', async () => {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ auth: 'tokens', featureFlags: { dockActions: true } }));
    const hub = await serve(hubRoutes);
    expect(await runJoin([hub.url, '--code', 'ABCD-EFGH', '--direct', 'https://srv.example:4123/'], io())).toBe(0);
    const sent = hub.calls[0].body;
    expect(sent).toMatchObject({ code: 'ABCD-EFGH', nodeId: 'srv', mode: 'direct', url: 'https://srv.example:4123', hubToken: expect.stringMatching(/^hkh_[A-Za-z0-9_-]{43}$/) });
    const hubJson = JSON.parse(fs.readFileSync(path.join(dir, 'hub.json'), 'utf8'));
    expect(hubJson).toMatchObject({ nodeId: 'srv', hubUrl: hub.url, mode: 'direct', tunnel: false, url: 'https://srv.example:4123', hubTokenHash: sha256(sent.hubToken), allow: ALLOW_OFF });
    expect(JSON.stringify(hubJson)).not.toContain(sent.hubToken);
    expect(fs.readFileSync(path.join(dir, 'hub-token'), 'utf8').trim()).toBe(NODE_TOKEN);
    expect(fs.statSync(path.join(dir, 'hub.json')).mode & 0o777).toBe(0o600);
    // hooked is down: the switch went into settings.json, the other keys kept.
    const settings = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    expect(settings).toMatchObject({ auth: 'tokens', featureFlags: { dockActions: true }, extensions: { node: true } });
    // The config the node module reads back.
    expect(resolveHubConfig({ file: hubJson, env: {} }).direct).toMatchObject({ nodeId: 'srv', hubTokenHash: sha256(sent.hubToken) });
  });

  it('hub-status reports direct mode and exits 0', async () => {
    fs.writeFileSync(path.join(dir, 'hub.json'), JSON.stringify({ nodeId: 'srv', hubUrl: 'https://hub.example', mode: 'direct', tunnel: false, url: 'https://srv.example', hubTokenHash: 'a'.repeat(64) }));
    const local = await serve({ 'GET /api/node/info': () => [200, { id: 'srv', hub: { url: 'https://hub.example', status: 'direct', mode: 'direct', lastContact: null } }] });
    expect(await runStatus(['--local-url', local.url], io())).toBe(0);
    expect(lines()).toMatch(/Mode: +direct/);
    expect(lines()).toMatch(/Direct: +active/);
  });
});
