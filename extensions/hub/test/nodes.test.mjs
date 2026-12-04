/*
 * The hub's node registry (nodes.json in a tmpdir): enrolment, token verification, revocation, the
 * auth verifier, the listing and the transports.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-nodes-'));
process.env.HOOKED_DATA_DIR = TMP;
const { installHubContext } = await import('./context.mjs');
const CTX = await installHubContext();

let nodes, auth;
beforeAll(async () => {
  nodes = await import('../server/nodes.js');
  auth = await import('../../../server/auth.js');
});
afterAll(() => {
  nodes.stopNodes();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const ev = (token, pathname) => {
  const url = `http://hub.test${pathname}`;
  return { url: new URL(url), request: new Request(url, { headers: { authorization: `Bearer ${token}` } }) };
};

describe('nodes.json', () => {
  it('starts empty', () => {
    expect(nodes.listNodes()).toEqual([]);
    expect(nodes.transportFor('nope')).toBeNull();
  });

  it('adds a node, returns its token once and stores only its hash (0600)', () => {
    const { id, label, mode, token } = nodes.addNode({ id: 'Laptop', label: 'My laptop' });
    expect({ id, label, mode }).toEqual({ id: 'laptop', label: 'My laptop', mode: 'tunnel' });
    expect(token).toMatch(/^hkn_/);
    const raw = fs.readFileSync(nodes.nodesFile(), 'utf8');
    expect(raw).not.toContain(token);
    expect(JSON.parse(raw)[0]).toMatchObject({ id: 'laptop', mode: 'tunnel', tokenHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(fs.statSync(nodes.nodesFile()).mode & 0o777).toBe(0o600);
    expect(() => nodes.addNode({ id: 'laptop' })).toThrow(/already exists/);
    expect(() => nodes.addNode({ id: '../x' })).toThrow(/node id/);
  });

  it('verifies a node token, and nothing else', () => {
    const { token } = nodes.addNode({ id: 'box' });
    expect(nodes.verifyNodeToken(token)?.id).toBe('box');
    expect(nodes.verifyNodeToken(token + 'x')).toBeNull();
    expect(nodes.verifyNodeToken('hkd_device')).toBeNull();
    expect(nodes.verifyNodeToken(null)).toBeNull();
  });

  it('lists the nodes with their state', () => {
    expect(nodes.listNodes()).toEqual([
      { id: 'laptop', label: 'My laptop', mode: 'tunnel', status: 'offline', lastSeen: null, version: null },
      { id: 'box', label: 'box', mode: 'tunnel', status: 'offline', lastSeen: null, version: null },
    ]);
  });

  it('revokes a node: its token stops working', () => {
    const { token } = nodes.addNode({ id: 'gone' });
    expect(nodes.verifyNodeToken(token)).not.toBeNull();
    expect(nodes.revokeNode('gone')).toBe(true);
    expect(nodes.verifyNodeToken(token)).toBeNull();
    expect(nodes.revokeNode('gone')).toBe(false);
    expect(nodes.listNodes().map((n) => n.id)).toEqual(['laptop', 'box']);
  });

  it('parses direct entries (V2) and drops broken ones', () => {
    expect(nodes.normalizeRegistry([
      { id: 'd', label: 'Direct', mode: 'direct', url: 'https://d.example', token: 't' },
      { id: 'd', mode: 'direct', url: 'https://dup', token: 't' },
      { id: 'BAD ID', mode: 'tunnel', tokenHash: 'a'.repeat(64) },
      { id: 'nohash', mode: 'tunnel' },
      null,
    ])).toEqual([{ id: 'd', label: 'Direct', mode: 'direct', url: 'https://d.example', token: 't' }]);
  });

  it('gives a direct node a direct transport (unreachable: 502, offline)', async () => {
    const list = JSON.parse(fs.readFileSync(nodes.nodesFile(), 'utf8'));
    fs.writeFileSync(nodes.nodesFile(), JSON.stringify([...list, { id: 'direct1', mode: 'direct', url: 'http://127.0.0.1:9', token: 't' }]));
    const t = nodes.transportFor('direct1');
    expect(t.mode).toBe('direct');
    expect((await t.request('GET', '/api/sessions')).status).toBe(502);
    expect(t.status()).toBe('offline');
    nodes.revokeNode('direct1');
  });
});

describe('lifecycle and the auth verifier', () => {
  it('registers the verifier on start: a node token is a node principal on the tunnel only', async () => {
    const { token } = nodes.addNode({ id: 'withauth' });
    expect(await auth.authenticate(ev(token, '/api/hub/tunnel'))).toBeNull(); // not started yet
    let changes = 0;
    const off = nodes.onNodesChange(() => { changes++; });
    nodes.startNodes();
    expect(nodes.nodesRunning()).toBe(true);
    expect(await auth.authenticate(ev(token, '/api/hub/tunnel'))).toMatchObject({ kind: 'node', id: 'withauth', scopes: ['node'] });
    expect(await auth.authenticate(ev(token, '/api/hub/tunnel/abc/chunk'))).toMatchObject({ kind: 'node', id: 'withauth' });
    expect(await auth.authenticate(ev(token, '/api/sessions'))).toBeNull();
    expect(await auth.authenticate(ev(token, '/api/hub/tunnelx'))).toBeNull();
    nodes.revokeNode('withauth');
    expect(changes).toBeGreaterThan(0);
    off();
  });

  it('a tunnel transport answers 502 node offline while the node has no channel', async () => {
    const t = nodes.transportFor('laptop');
    expect(t.mode).toBe('tunnel');
    const r = await t.request('GET', '/api/sessions');
    expect(r.status).toBe(502);
    expect(await r.json()).toEqual({ ok: false, error: 'node offline' });
  });

  it('unregisters everything on stop', async () => {
    const { token } = nodes.addNode({ id: 'late' });
    expect(await auth.authenticate(ev(token, '/api/hub/tunnel'))).not.toBeNull();
    nodes.stopNodes();
    expect(nodes.nodesRunning()).toBe(false);
    expect(await auth.authenticate(ev(token, '/api/hub/tunnel'))).toBeNull();
    const r = await nodes.tunnelRoutes.tunnel(new Request('http://hub.test/api/hub/tunnel'));
    expect(r.status).toBe(503);
  });
});
