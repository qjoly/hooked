/*
 * Node enrolment on the hub: one-time codes (format, expiry, single use, hash-only storage), the
 * public exchange and its error statuses, the rate limit, the guard's exempt path, a node leaving,
 * the owner revoking. Settings in a tmpdir with the multiMachine flag on.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-enroll-'));
process.env.HOOKED_DATA_DIR = TMP;
fs.writeFileSync(path.join(TMP, 'settings.json'), JSON.stringify({ auth: 'off', featureFlags: { multiMachine: true } }));

let enroll, nodes, api, auth;
beforeAll(async () => {
  enroll = await import('../server/enroll.js');
  nodes = await import('../server/nodes.js');
  api = await import('../api.js');
  auth = await import('../../../server/auth.js');
  nodes.startNodes();
});
afterAll(() => {
  nodes.stopNodes();
  fs.rmSync(TMP, { recursive: true, force: true });
});
beforeEach(() => enroll._resetEnroll());
afterEach(() => vi.useRealTimers());

const OWNER = { kind: 'user', id: 'owner', scopes: ['read', 'drive', 'admin'], via: 'cookie' };
let ipSeq = 0;
// A SvelteKit-ish event. `ip` defaults to a fresh address per call, so the rate limit stays out of
// the tests that are not about it.
function ev(method, pathname, { body, principal = null, ip = `10.0.0.${++ipSeq % 250}`, headers = {} } = {}) {
  const url = new URL(`http://hub.test${pathname}`);
  const init = { method, headers: { host: 'hub.test', ...headers } };
  if (body !== undefined) { init.body = typeof body === 'string' ? body : JSON.stringify(body); init.headers['content-type'] = 'application/json'; }
  return { url, request: new Request(url, init), locals: { principal }, getClientAddress: () => ip };
}
const call = async (handler, event) => {
  const r = await handler(event);
  return { status: r.status, body: await r.json(), headers: r.headers };
};
const newCode = async (label) => (await call(api.enrollCodesPOST, ev('POST', '/api/hub/enroll-codes', { principal: OWNER, body: label ? { label } : {} }))).body;

describe('enrolment codes', () => {
  it('have the XXXX-XXXX format over an unambiguous alphabet', () => {
    for (let i = 0; i < 50; i++) {
      const { id, code } = enroll.createCode();
      enroll.cancelCode(id);
      expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      expect(code).not.toMatch(/[01OI]/);
    }
  });

  it('are capped at 20 pending', () => {
    for (let i = 0; i < 20; i++) enroll.createCode();
    expect(() => enroll.createCode()).toThrow(/too many pending/);
  });

  it('are stored as a hash only, and listed without the code', () => {
    const { id, code, label } = enroll.createCode({ label: 'My laptop' });
    expect(label).toBe('My laptop');
    const recs = enroll._codeRecords();
    expect(recs).toHaveLength(1);
    expect(JSON.stringify(recs)).not.toContain(code);
    expect(recs[0].hash).toMatch(/^[0-9a-f]{64}$/);
    expect(enroll.listCodes()).toEqual([{ id, label: 'My laptop', expiresAt: expect.any(String) }]);
    expect(JSON.stringify(enroll.listCodes())).not.toContain(code);
  });

  it('expire after 15 minutes', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { code, expiresAt } = enroll.createCode();
    expect(Date.parse(expiresAt) - Date.now()).toBe(15 * 60 * 1000);
    vi.setSystemTime(Date.now() + 15 * 60 * 1000 + 1);
    expect(enroll.listCodes()).toEqual([]);
    const r = enroll.enroll({ code, nodeId: 'late-box' }, { addNode: nodes.addNode, idOk: nodes.validNodeId });
    expect(r.status).toBe(401);
  });

  it('accept the code typed in lower case or without the dash', () => {
    expect(enroll.normalizeCode('abcd efgh')).toBe('ABCD-EFGH');
    expect(enroll.normalizeCode('ABCDEFGH')).toBe('ABCD-EFGH');
    expect(enroll.normalizeCode('ABC')).toBeNull();
    expect(enroll.normalizeCode(42)).toBeNull();
  });

  it('can be cancelled', () => {
    const { id, code } = enroll.createCode();
    expect(enroll.cancelCode(id)).toBe(true);
    expect(enroll.cancelCode(id)).toBe(false);
    expect(enroll.enroll({ code, nodeId: 'x1' }, { addNode: nodes.addNode, idOk: nodes.validNodeId }).status).toBe(401);
  });
});

describe('POST /api/hub/enroll-codes and friends (owner only)', () => {
  it('creates a code and answers the hub URL the browser used', async () => {
    const r = await call(api.enrollCodesPOST, ev('POST', '/api/hub/enroll-codes', {
      principal: OWNER, body: { label: 'Laptop' }, headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'hooked.example.org, inner' },
    }));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, code: expect.stringMatching(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/), expiresAt: expect.any(String), hubUrl: 'https://hooked.example.org' });
    expect(r.headers.get('cache-control')).toBe('no-store');
    const plain = await newCode();
    expect(plain.hubUrl).toBe('http://hub.test');
  });

  it('lists and cancels pending codes, never showing the code', async () => {
    const c = await newCode('Box');
    const list = await call(api.enrollCodesGET, ev('GET', '/api/hub/enroll-codes', { principal: OWNER }));
    expect(list.body.codes).toEqual([{ id: c.id, label: 'Box', expiresAt: c.expiresAt }]);
    expect(JSON.stringify(list.body)).not.toContain(c.code);
    expect((await call(api.enrollCodesDELETE, ev('DELETE', `/api/hub/enroll-codes?id=${c.id}`, { principal: OWNER }))).status).toBe(200);
    expect((await call(api.enrollCodesDELETE, ev('DELETE', `/api/hub/enroll-codes?id=${c.id}`, { principal: OWNER }))).status).toBe(404);
    expect((await call(api.enrollCodesDELETE, ev('DELETE', '/api/hub/enroll-codes', { principal: OWNER }))).status).toBe(400);
  });

  it('refuses a non-owner (a device token, or anonymous from another machine with auth off)', async () => {
    const device = { kind: 'device', id: 'd', scopes: ['read', 'drive'] };
    expect((await call(api.enrollCodesPOST, ev('POST', '/api/hub/enroll-codes', { principal: device, body: {} }))).status).toBe(403);
    expect((await call(api.enrollCodesGET, ev('GET', '/api/hub/enroll-codes', { ip: '10.1.1.1' }))).status).toBe(403);
    // auth off + loopback: allowed (canManageCredentials)
    expect((await call(api.enrollCodesGET, ev('GET', '/api/hub/enroll-codes', { ip: '127.0.0.1' }))).status).toBe(200);
  });
});

describe('POST /api/hub/enroll', () => {
  const post = (body, opts) => call(api.enrollPOST, ev('POST', '/api/hub/enroll', { body, ...opts }));

  it('exchanges a code for a node token, once', async () => {
    const { code } = await newCode('Work laptop');
    const r = await post({ code, nodeId: 'work-laptop' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, nodeId: 'work-laptop', token: expect.stringMatching(/^hkn_/) });
    expect(nodes.verifyNodeToken(r.body.token)?.id).toBe('work-laptop');
    expect(nodes.listNodes().find((n) => n.id === 'work-laptop')).toMatchObject({ label: 'Work laptop', mode: 'tunnel' });
    expect(enroll.listCodes()).toEqual([]);
    expect((await post({ code, nodeId: 'again' })).status).toBe(401); // single use
  });

  it('prefers the label the node sends', async () => {
    const { code } = await newCode('From hub');
    const r = await post({ code: code.toLowerCase(), nodeId: 'labelled', label: 'From node' });
    expect(r.status).toBe(200);
    expect(nodes.listNodes().find((n) => n.id === 'labelled').label).toBe('From node');
  });

  it('400 on a bad body or a bad node id, leaving the code usable', async () => {
    const { code } = await newCode();
    expect((await post('not json')).status).toBe(400);
    expect((await post({ code })).status).toBe(400);
    expect((await post({ code, nodeId: '../etc' })).status).toBe(400);
    expect((await post({ code, nodeId: 'ok-after-400' })).status).toBe(200);
  });

  it('401 on an unknown code', async () => {
    await newCode();
    const r = await post({ code: 'AAAA-AAAA', nodeId: 'nobody' });
    expect(r.status).toBe(401);
    expect(r.body.ok).toBe(false);
  });

  it('409 when the node id exists, and the code stays usable', async () => {
    nodes.addNode({ id: 'taken' });
    const { code } = await newCode();
    const r = await post({ code, nodeId: 'taken' });
    expect(r.status).toBe(409);
    expect(enroll.listCodes()).toHaveLength(1);
    expect((await post({ code, nodeId: 'taken-2' })).status).toBe(200);
  });

  it('429 after 10 failures from one address in 15 minutes', async () => {
    const ip = '192.0.2.7';
    const { code } = await newCode();
    for (let i = 0; i < 10; i++) expect((await post({ code: 'ZZZZ-ZZZZ', nodeId: 'x' }, { ip })).status).toBe(401);
    const r = await post({ code, nodeId: 'blocked' }, { ip });
    expect(r.status).toBe(429);
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    // another address is not affected, and the valid code was not burnt
    expect((await post({ code, nodeId: 'elsewhere' }, { ip: '192.0.2.8' })).status).toBe(200);
  });
});

describe('codes bound to a node (the Che controller)', () => {
  it('only enroll that node id, and mark the node with its owner', async () => {
    const { code } = enroll.createCode({ label: 'ws', nodeId: 'che-0001', owner: 'che', ttlMs: 30 * 60 * 1000 });
    const wrong = await call(api.enrollPOST, ev('POST', '/api/hub/enroll', { body: { code, nodeId: 'laptop' } }));
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toMatch(/che-0001/);
    const ok = await call(api.enrollPOST, ev('POST', '/api/hub/enroll', { body: { code, nodeId: 'che-0001' } }));
    expect(ok.status).toBe(200);
    expect(nodes.listNodes().find((n) => n.id === 'che-0001')).toMatchObject({ owner: 'che' });
    nodes.revokeNode('che-0001');
  });
});

describe('the guard', () => {
  const decide = (pathname, method = 'POST', principal = null) => auth.guardDecision({ mode: 'login', method, pathname, principal });

  it('lets /api/hub/enroll through without a principal, and nothing else of the hub', () => {
    expect(auth.isExemptPath('/api/hub/enroll')).toBe(true);
    expect(decide('/api/hub/enroll')).toEqual({ allow: true });
    expect(decide('/api/hub/enroll-codes')).toMatchObject({ allow: false, status: 401 });
    expect(decide('/api/hub/enroll-codes', 'GET')).toMatchObject({ allow: false, status: 401 });
    expect(decide('/api/hub/enroll/x')).toMatchObject({ allow: false, status: 401 });
    expect(decide('/api/hub/nodes', 'DELETE')).toMatchObject({ allow: false, status: 401 });
  });

  it('lets a node principal leave, and keeps it off the owner routes', () => {
    const node = { kind: 'node', id: 'n', scopes: ['node'] };
    expect(decide('/api/hub/tunnel/leave', 'POST', node)).toEqual({ allow: true });
    expect(decide('/api/hub/enroll-codes', 'POST', node)).toMatchObject({ allow: false, status: 403 });
    expect(decide('/api/hub/nodes', 'DELETE', node)).toMatchObject({ allow: false, status: 403 });
  });
});

describe('leaving and revoking', () => {
  const leave = (token, nodeId) => call(api.tunnelLeavePOST, ev('POST', '/api/hub/tunnel/leave', {
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(nodeId ? { 'x-hooked-node': nodeId } : {}) },
  }));

  it('a node leaves with its own token', async () => {
    const { token } = nodes.addNode({ id: 'leaver' });
    const other = nodes.addNode({ id: 'bystander' });
    expect((await leave(null, 'leaver')).status).toBe(401);
    expect((await leave('hkn_nope', 'leaver')).status).toBe(401);
    expect((await leave(token, null)).status).toBe(400);
    expect((await leave(other.token, 'leaver')).status).toBe(403);
    const r = await leave(token, 'leaver');
    expect(r).toMatchObject({ status: 200, body: { ok: true, nodeId: 'leaver' } });
    expect(nodes.verifyNodeToken(token)).toBeNull();
    expect(nodes.listNodes().some((n) => n.id === 'leaver')).toBe(false);
    expect(nodes.verifyNodeToken(other.token)?.id).toBe('bystander');
  });

  it('the owner revokes a node', async () => {
    const { token } = nodes.addNode({ id: 'revoked' });
    const del = (id, principal = OWNER, ip) => call(api.nodesDELETE, ev('DELETE', `/api/hub/nodes${id ? `?id=${id}` : ''}`, { principal, ip }));
    expect((await del('revoked', null, '10.9.9.9')).status).toBe(403);
    expect((await del(null)).status).toBe(400);
    expect((await del('revoked')).status).toBe(200);
    expect(nodes.verifyNodeToken(token)).toBeNull();
    expect((await del('revoked')).status).toBe(404);
  });

  it('every route answers 404 while the multiMachine flag is off', async () => {
    const file = path.join(TMP, 'settings.json');
    const saved = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, JSON.stringify({ auth: 'off' }));
    // settings are cached by mtime: make sure it moves
    const t = new Date(Date.now() + 5000);
    fs.utimesSync(file, t, t);
    try {
      expect((await call(api.enrollPOST, ev('POST', '/api/hub/enroll', { body: {} }))).status).toBe(404);
      expect((await call(api.enrollCodesPOST, ev('POST', '/api/hub/enroll-codes', { principal: OWNER, body: {} }))).status).toBe(404);
      expect((await call(api.tunnelLeavePOST, ev('POST', '/api/hub/tunnel/leave'))).status).toBe(404);
      expect((await call(api.nodesDELETE, ev('DELETE', '/api/hub/nodes?id=x', { principal: OWNER }))).status).toBe(404);
    } finally {
      fs.writeFileSync(file, saved);
      const t2 = new Date(Date.now() + 10000);
      fs.utimesSync(file, t2, t2);
    }
  });
});
