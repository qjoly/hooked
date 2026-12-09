/*
 * Direct mode on the hub (optional): DirectTransport against a node:http stub (streaming both ways,
 * header hygiene, abort, first-byte timeout, a node refusing the token), the health poll, the
 * registry's direct entries, and enrolment in direct mode (URL rule, hub token).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { until } from './httpHarness.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-direct-'));
process.env.HOOKED_DATA_DIR = TMP;
fs.writeFileSync(path.join(TMP, 'settings.json'), JSON.stringify({ auth: 'off', featureFlags: { multiMachine: true } }));
const { installHubContext } = await import('./context.mjs');
const CTX = await installHubContext();

let transport, nodes, enroll;
beforeAll(async () => {
  transport = await import('../server/transport.js');
  nodes = await import('../server/nodes.js');
  enroll = await import('../server/enroll.js');
});
afterAll(() => {
  nodes.stopNodes();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const TOKEN = 'hkh_' + 'a'.repeat(43);

// A node stub: `handler(req, res, body)` per request; records every request.
async function nodeStub(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      calls.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'authentication required' }));
      }
      handler(req, res, body);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    calls,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

const json = (res, status, data, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(data)); };

describe('DirectTransport', () => {
  let node;
  const sse = { res: null };
  beforeAll(async () => {
    node = await nodeStub((req, res, body) => {
      if (req.url === '/api/echo') return json(res, 200, { method: req.method, body }, { 'set-cookie': 'x=1', 'x-node': 'yes' });
      if (req.url === '/api/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: one\n\n');
        sse.res = res;
        return;
      }
      if (req.url === '/api/slow') return; // never answers
      json(res, 404, { error: 'nope' });
    });
  });
  afterAll(() => node.close());
  const entry = () => ({ id: 'box', url: node.url + '/', token: TOKEN });

  it('sends the bearer, strips the caller\'s credentials and hop-by-hop headers, relays the body', async () => {
    const t = transport.directTransport(entry(), () => 'online');
    const r = await t.request('POST', '/api/echo', {
      headers: { authorization: 'Bearer user', cookie: 'hooked_session=s', 'x-forwarded-for': '1.2.3.4', 'x-hooked-node': 'h', 'content-type': 'application/json', connection: 'close' },
      body: Buffer.from('{"a":1}'),
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ method: 'POST', body: '{"a":1}' });
    expect(r.headers.get('set-cookie')).toBeNull();
    expect(r.headers.get('x-node')).toBe('yes');
    const h = node.calls.at(-1).headers;
    expect(h.authorization).toBe(`Bearer ${TOKEN}`);
    expect(h.cookie).toBeUndefined();
    expect(h['x-forwarded-for']).toBeUndefined();
    expect(h['x-hooked-node']).toBeUndefined();
    expect(h['content-type']).toBe('application/json');
  });

  it('streams a request body', async () => {
    const t = transport.directTransport(entry(), () => 'online');
    const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('ab')); c.enqueue(new TextEncoder().encode('cd')); c.close(); } });
    const r = await t.request('PUT', '/api/echo', { body });
    expect((await r.json()).body).toBe('abcd');
  });

  it('streams the response as it comes (SSE), and the caller\'s abort cancels it', async () => {
    const t = transport.directTransport(entry(), () => 'online');
    const ac = new AbortController();
    const r = await t.request('GET', '/api/stream', { signal: ac.signal });
    expect(r.headers.get('content-type')).toBe('text/event-stream');
    const reader = r.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: one\n\n');
    sse.res.write('data: two\n\n');
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: two\n\n');
    const closed = new Promise((res) => sse.res.on('close', res));
    ac.abort();
    await expect(reader.read()).rejects.toThrow();
    await closed; // the node saw the connection go
  });

  it('rejects with AbortError on an abort before the response', async () => {
    const t = transport.directTransport(entry(), () => 'online');
    const ac = new AbortController();
    const p = t.request('GET', '/api/slow', { signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    const pre = new AbortController();
    pre.abort();
    await expect(t.request('GET', '/api/echo', { signal: pre.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('answers 504 when the node sends nothing in time, 502 when it is unreachable', async () => {
    const slow = transport.directTransport(entry(), () => 'online', { firstByteMs: 80 });
    const r = await slow.request('GET', '/api/slow');
    expect(r.status).toBe(504);
    const dead = transport.directTransport({ id: 'x', url: 'http://127.0.0.1:9', token: TOKEN }, () => 'offline');
    const d = await dead.request('GET', '/api/sessions');
    expect(d.status).toBe(502);
    expect((await d.json()).error).toMatch(/unreachable/);
  });

  it('relays the node\'s 401 when it refuses the token', async () => {
    const t = transport.directTransport({ ...entry(), token: 'hkh_wrong' }, () => 'online');
    const r = await t.request('GET', '/api/echo');
    expect(r.status).toBe(401);
  });
});

describe('probeDirect (health poll)', () => {
  let node;
  let info;
  beforeAll(async () => {
    node = await nodeStub((req, res) => (req.url === '/api/node/info' ? json(res, 200, info) : json(res, 404, {})));
  });
  afterAll(() => node.close());

  it('online with the version; incompatible for another node or no node info; offline on 401 or unreachable', async () => {
    const e = { id: 'box', url: node.url, token: TOKEN };
    info = { id: 'box', version: '9.9.9', role: 'node', hub: null };
    expect(await transport.probeDirect(e)).toEqual({ status: 'online', version: '9.9.9' });
    info = { id: 'other', version: '1' };
    expect((await transport.probeDirect(e)).status).toBe('incompatible');
    info = { hello: 'world' };
    expect((await transport.probeDirect(e)).status).toBe('incompatible');
    expect(await transport.probeDirect({ ...e, token: 'bad' })).toMatchObject({ status: 'offline', error: expect.stringMatching(/refused/) });
    expect((await transport.probeDirect({ ...e, url: 'http://127.0.0.1:9' })).status).toBe('offline');
  });
});

describe('the registry and direct nodes', () => {
  let node;
  let up = true;
  beforeAll(async () => {
    node = await nodeStub((req, res) => {
      if (!up) { res.writeHead(503); return res.end(); }
      if (req.url === '/api/node/info') return json(res, 200, { id: 'srv', version: '2.0.0' });
      if (req.url === '/api/sessions') return json(res, 200, [{ id: 's1' }]);
      json(res, 404, {});
    });
  });
  afterAll(() => node.close());

  it('adds a direct node: hub token kept to call it, its own token hashed (0600)', () => {
    const r = nodes.addNode({ id: 'srv', label: 'Server', mode: 'direct', url: node.url + '/', hubToken: TOKEN });
    expect(r).toMatchObject({ id: 'srv', label: 'Server', mode: 'direct', token: expect.stringMatching(/^hkn_/) });
    const saved = JSON.parse(fs.readFileSync(nodes.nodesFile(), 'utf8')).find((n) => n.id === 'srv');
    expect(saved).toMatchObject({ mode: 'direct', url: node.url, token: TOKEN, tokenHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(JSON.stringify(saved)).not.toContain(r.token);
    expect(fs.statSync(nodes.nodesFile()).mode & 0o777).toBe(0o600);
    // Its node token signs it out (leave) but opens no tunnel channel.
    expect(nodes.verifyNodeToken(r.token)?.id).toBe('srv');
  });

  it('polls a direct node: online in listNodes with its version, and onNodesChange fires', async () => {
    let changes = 0;
    const off = nodes.onNodesChange(() => { changes++; });
    nodes.startNodes();
    await until(() => nodes.listNodes().find((n) => n.id === 'srv')?.status === 'online');
    expect(nodes.listNodes().find((n) => n.id === 'srv')).toMatchObject({ mode: 'direct', status: 'online', version: '2.0.0', lastSeen: expect.any(String) });
    expect(changes).toBeGreaterThan(0);
    const t = nodes.transportFor('srv');
    expect(t.mode).toBe('direct');
    expect(t.status()).toBe('online');
    expect(await (await t.request('GET', '/api/sessions')).json()).toEqual([{ id: 's1' }]);
    up = false;
    await nodes.pollDirect('srv');
    expect(t.status()).toBe('offline');
    up = true;
    await nodes.pollDirect('srv');
    expect(t.status()).toBe('online');
    off();
  });

  it('refuses a tunnel channel to a direct node', async () => {
    const { token } = (() => { nodes.revokeNode('srv2'); return nodes.addNode({ id: 'srv2', mode: 'direct', url: node.url, hubToken: TOKEN }); })();
    const r = await nodes.tunnelRoutes.tunnel(new Request('http://hub.test/api/hub/tunnel', { headers: { authorization: `Bearer ${token}`, 'x-hooked-node': 'srv2' } }));
    expect(r.status).toBe(401);
  });

  it('a direct node leaves with its own token; revoke removes the entry', async () => {
    const { token } = nodes.addNode({ id: 'srv3', mode: 'direct', url: node.url, hubToken: TOKEN });
    const r = await nodes.tunnelRoutes.leave(new Request('http://hub.test/api/hub/tunnel/leave', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-hooked-node': 'srv3' } }));
    expect(r.status).toBe(200);
    expect(nodes.listNodes().some((n) => n.id === 'srv3')).toBe(false);
    expect(nodes.revokeNode('srv2')).toBe(true);
    expect(nodes.transportFor('srv2')).toBeNull();
  });
});

describe('enrolment in direct mode', () => {
  beforeEach(() => enroll._resetEnroll());
  const run = (body) => enroll.enroll(body, { addNode: nodes.addNode, idOk: nodes.validNodeId });

  it('validates the node URL: https, or http on loopback only', () => {
    expect(enroll.directUrlProblem('https://node.example:4123')).toBeNull();
    expect(enroll.directUrlProblem('https://node.example/hooked/')).toBeNull();
    expect(enroll.directUrlProblem('http://localhost:4181')).toBeNull();
    expect(enroll.directUrlProblem('http://127.0.0.1:4181')).toBeNull();
    expect(enroll.directUrlProblem('http://[::1]:4181')).toBeNull();
    expect(enroll.directUrlProblem('http://192.168.1.10:4123')).toMatch(/plain http/);
    expect(enroll.directUrlProblem('http://node.example')).toMatch(/plain http/);
    expect(enroll.directUrlProblem('ftp://node.example')).toMatch(/only https/);
    expect(enroll.directUrlProblem('https://u:p@node.example')).toMatch(/credentials/);
    expect(enroll.directUrlProblem('https://node.example/?x=1')).toMatch(/query/);
    expect(enroll.directUrlProblem('nope')).toMatch(/not a URL/);
    expect(enroll.directUrlProblem(undefined)).toBeTruthy();
  });

  it('enrols a direct node, storing its URL and hub token', () => {
    const { code } = enroll.createCode({ label: 'Srv' });
    const r = run({ code, nodeId: 'dnode', mode: 'direct', url: 'https://dnode.example:4123/', hubToken: TOKEN });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, nodeId: 'dnode', mode: 'direct', token: expect.stringMatching(/^hkn_/) });
    const saved = JSON.parse(fs.readFileSync(nodes.nodesFile(), 'utf8')).find((n) => n.id === 'dnode');
    expect(saved).toMatchObject({ label: 'Srv', mode: 'direct', url: 'https://dnode.example:4123', token: TOKEN });
    nodes.revokeNode('dnode');
  });

  it('400 on a bad URL, a missing/short hub token or an unknown mode, and the code stays usable', () => {
    const { code } = enroll.createCode();
    expect(run({ code, nodeId: 'd2', mode: 'direct', url: 'http://10.0.0.2:4123', hubToken: TOKEN }).status).toBe(400);
    expect(run({ code, nodeId: 'd2', mode: 'direct', url: 'https://d2.example' }).status).toBe(400);
    expect(run({ code, nodeId: 'd2', mode: 'direct', url: 'https://d2.example', hubToken: 'short' }).status).toBe(400);
    expect(run({ code, nodeId: 'd2', mode: 'carrier-pigeon' }).status).toBe(400);
    const ok = run({ code, nodeId: 'd2' });
    expect(ok.status).toBe(200);
    expect(ok.body.mode).toBeUndefined(); // tunnel enrolment answers as before
    expect(nodes.listNodes().find((n) => n.id === 'd2').mode).toBe('tunnel');
    nodes.revokeNode('d2');
  });
});
