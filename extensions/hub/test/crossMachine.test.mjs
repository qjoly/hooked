/*
 * V2 agent tools across machines, hub side: the tool definitions (shared with the node module), the
 * cross-node grant and its verifier scope, the guard rule, the /api/hub/cross route and the journal.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-cross-'));
process.env.HOOKED_DATA_DIR = TMP;
const { installHubContext } = await import('./context.mjs');
const CTX = await installHubContext();
const SETTINGS = path.join(TMP, 'settings.json');
const setFlags = (featureFlags) => fs.writeFileSync(SETTINGS, JSON.stringify({ featureFlags }));
setFlags({ multiMachine: true, multiMachineDrive: true });

const hubTools = require('../lib/machineTools.cjs');
const nodeTools = require('../../node/tools.cjs');
const fakeH = { httpRequest: async () => ({ ok: true }) };

let nodes, auth, journal, cross, api;
beforeAll(async () => {
  nodes = await import('../server/nodes.js');
  auth = await import('../../../server/auth.js');
  journal = await import('../server/journal.js');
  cross = await import('../server/cross.js');
  api = await (await import('./context.mjs')).hubApi(CTX);
});
afterAll(() => {
  nodes.stopNodes();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const NAMES = ['list_machines', 'machine_list_sessions', 'machine_get_session', 'machine_start_session', 'machine_reply', 'machine_interrupt', 'machine_stop'];

// A fake httpRequest recording the calls.
function fakeRequest(answers = {}) {
  const calls = [];
  const request = async (method, p, body, headers) => {
    calls.push({ method, path: p, body, headers });
    const hit = Object.entries(answers).find(([k]) => p.endsWith(k) || p.includes(k));
    return hit ? { ok: true, status: 200, data: hit[1] } : { ok: true, status: 200, data: { ok: true } };
  };
  return { calls, request };
}

describe('machine tools', () => {
  it('the hub and the node define the same tools, with the same schemas', () => {
    const h = hubTools.machineTools('/api/hub');
    const n = hubTools.machineTools(nodeTools.UPSTREAM_BASE);
    expect(h.map((t) => t.name)).toEqual(NAMES);
    expect(n.map((t) => t.name)).toEqual(NAMES);
    for (let i = 0; i < h.length; i++) {
      expect(n[i].inputSchema).toEqual(h[i].inputSchema);
      expect(h[i].inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
      expect(h[i].description).toMatch(/machine/i);
    }
    const byName = Object.fromEntries(h.map((t) => [t.name, t]));
    expect(byName.machine_start_session.inputSchema.required).toEqual(['machine', 'prompt']);
    expect(byName.machine_reply.inputSchema.required).toEqual(['machine', 'session', 'text']);
    // no core tool is shadowed
    const core = require('../../../mcp/server.cjs').TOOLS.map((t) => t.name);
    for (const t of NAMES) expect(core).not.toContain(t);
  });

  it('are only served with multiMachineDrive on (settings.json of HOOKED_DATA_DIR)', () => {
    const readFile = (on) => () => JSON.stringify({ featureFlags: { multiMachineDrive: on } });
    expect(hubTools.driveFlagOn({ env: { HOOKED_DATA_DIR: '/x' }, readFile: readFile(true) })).toBe(true);
    expect(hubTools.driveFlagOn({ env: { HOOKED_DATA_DIR: '/x' }, readFile: readFile(false) })).toBe(false);
    expect(hubTools.driveFlagOn({ env: { HOOKED_DATA_DIR: '/x' }, readFile: () => { throw new Error('ENOENT'); } })).toBe(false);
  });

  it('the node tools yield to the hub extension when it is on here; the hub and node files are one', () => {
    const write = (o) => fs.writeFileSync(SETTINGS, JSON.stringify(o));
    try {
      write({ featureFlags: { multiMachineDrive: true }, extensions: { node: true } });
      expect(nodeTools(fakeH).tools.map((t) => t.name)).toEqual(NAMES);
      write({ featureFlags: { multiMachineDrive: true }, extensions: { node: true, hub: true } });
      expect(nodeTools(fakeH).tools).toEqual([]);
      expect(require('../tools.cjs')(fakeH).tools.map((t) => t.name)).toEqual(NAMES);
      write({ featureFlags: { multiMachineDrive: false }, extensions: { node: true } });
      expect(nodeTools(fakeH).tools).toEqual([]);
      // Off, neither declares a name (the registry reads them on or off, and refuses a duplicate).
      write({ featureFlags: { multiMachineDrive: true }, extensions: { node: true } });
      expect(require('../tools.cjs')(fakeH).tools).toEqual([]);
      write({ featureFlags: { multiMachineDrive: true }, extensions: {} });
      expect(nodeTools(fakeH).tools).toEqual([]);
      write({ featureFlags: { multiMachineDrive: true, cheWorkspaces: true }, extensions: { hub: true } });
      expect(require('../tools.cjs')(fakeH).tools.map((t) => t.name)).toEqual([...NAMES, 'che_start_session', 'che_list_workspaces', 'che_delete_workspace']);
    } finally {
      setFlags({ multiMachine: true, multiMachineDrive: true });
    }
    // An extension may not import another's files: the shared files are copied, byte for byte.
    for (const f of ['machineTools.cjs', 'hubUrl.js']) {
      expect(fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'node', 'lib', f), 'utf8'), f)
        .toBe(fs.readFileSync(path.join(import.meta.dirname, '..', 'lib', f), 'utf8'));
    }
  });

  it('call the hub routes on the hub, the upstream routes on a node, with the caller key', async () => {
    const { calls, request } = fakeRequest({
      '/nodes': { nodes: [{ id: 'box', label: 'Box', mode: 'tunnel', status: 'online', lastSeen: null, version: '2.0.0', crossNode: true }] },
    });
    const env = { HOOKED_LAUNCH_KEY: 'k-123' };
    const h = Object.fromEntries(hubTools.machineTools('/api/hub', { request, env }).map((t) => [t.name, t]));
    const r = await h.list_machines.run({});
    expect(r.data).toEqual({ machines: [{ id: 'box', label: 'Box', status: 'online', version: '2.0.0' }] });
    await h.machine_reply.run({ machine: 'box', session: 's1', text: 'hi' });
    await h.machine_interrupt.run({ machine: 'box', session: 's1' });
    await h.machine_stop.run({ machine: 'box', session: 's1' });
    await h.machine_start_session.run({ machine: 'box', cwd: '/w', prompt: 'go', mode: 'plan' });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/hub/nodes',
      'POST /api/hub/cross/box/api/reply',
      'POST /api/hub/cross/box/api/interrupt',
      'POST /api/hub/cross/box/api/kill',
      'POST /api/hub/cross/box/api/launch',
    ]);
    expect(calls[1].body).toEqual({ id: 's1', text: 'hi' });
    expect(calls[4].body).toEqual({ cwd: '/w', prompt: 'go', permissionMode: 'plan' });
    expect(calls.every((c) => c.headers['x-hooked-caller-key'] === 'k-123')).toBe(true);

    const n = Object.fromEntries(hubTools.machineTools(nodeTools.UPSTREAM_BASE, { request, env: {} }).map((t) => [t.name, t]));
    await n.list_machines.run({});
    await n.machine_get_session.run({ machine: 'hub-x', session: 'a b' });
    expect(calls.slice(-2).map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/node/upstream/nodes',
      'GET /api/node/upstream/cross/hub-x/api/session?id=a%20b',
    ]);
    expect(calls.at(-1).headers).toEqual({});
  });

  it('summarise a session (status, pending question, last assistant message) and resolve a project name', async () => {
    const detail = {
      id: 's1', title: 'T', project: '/w', state: 'attention', live: true, model: 'opus', permissionMode: 'default',
      pendingQuestion: { kind: 'question', questions: [{ question: 'Which one?' }] }, pendingPlan: null,
      messages: [{ role: 'user', text: 'hello' }, { role: 'assistant', text: 'first' }, { role: 'assistant', text: 'last answer' }, { role: 'user', text: 'secret' }],
    };
    const { calls, request } = fakeRequest({ '/api/session?id=s1': detail, '/api/sessions': { sessions: [{ id: 'x', project: '/home/me/app', projectName: 'app' }] } });
    const t = Object.fromEntries(hubTools.machineTools('/api/hub', { request, env: {} }).map((x) => [x.name, x]));
    const r = await t.machine_get_session.run({ machine: 'box', session: 's1' });
    expect(r.data).toMatchObject({ machine: 'box', id: 's1', state: 'attention', lastAssistantMessage: 'last answer', pendingQuestion: { questions: ['Which one?'] } });
    expect(r.data.lastMessages).toBeUndefined();
    const r2 = await t.machine_get_session.run({ machine: 'box', session: 's1', lastMessages: 2 });
    expect(r2.data.lastMessages.map((m) => m.text)).toEqual(['last answer', 'secret']);
    await t.machine_start_session.run({ machine: 'box', project: 'app', prompt: 'go' });
    expect(calls.at(-1)).toMatchObject({ path: '/api/hub/cross/box/api/launch', body: { cwd: '/home/me/app', prompt: 'go' } });
    expect((await t.machine_start_session.run({ machine: 'box', project: 'nope', prompt: 'go' })).error).toMatch(/no project/);
    expect((await t.machine_reply.run({ machine: 'box', session: 's1' })).error).toMatch(/missing text/);
  });
});

describe('hidden machines', () => {
  beforeAll(() => { nodes.addNode({ id: 'quiet' }); });

  it('is off by default, set and cleared by setHidden, kept in nodes.json and listed', () => {
    expect(nodes.listNodes().find((n) => n.id === 'quiet').hidden).toBeUndefined();
    expect(nodes.setHidden('quiet', true)).toEqual({ id: 'quiet', hidden: true });
    expect(JSON.parse(fs.readFileSync(nodes.nodesFile(), 'utf8')).find((n) => n.id === 'quiet').hidden).toBe(true);
    expect(nodes.listNodes().find((n) => n.id === 'quiet').hidden).toBe(true);
    expect(nodes.setHidden('nope', true)).toBeNull();
    nodes.setHidden('quiet', false);
    expect(JSON.parse(fs.readFileSync(nodes.nodesFile(), 'utf8')).find((n) => n.id === 'quiet').hidden).toBeUndefined();
  });
});

describe('cross-node grant', () => {
  let token;
  beforeAll(() => { token = nodes.addNode({ id: 'laptop' }).token; nodes.addNode({ id: 'box' }); });
  const ev = (pathname) => ({ url: new URL(`http://hub.test${pathname}`) });

  it('is off by default, set and withdrawn by setCrossNode, kept in nodes.json', () => {
    expect(nodes.crossNodeGranted('laptop')).toBe(false);
    expect(nodes.setCrossNode('laptop', true)).toEqual({ id: 'laptop', crossNode: true });
    expect(JSON.parse(fs.readFileSync(nodes.nodesFile(), 'utf8')).find((n) => n.id === 'laptop').crossNode).toBe(true);
    expect(nodes.crossNodeGranted('laptop')).toBe(true);
    expect(nodes.setCrossNode('nope', true)).toBeNull();
    nodes.setCrossNode('laptop', false);
    expect(JSON.parse(fs.readFileSync(nodes.nodesFile(), 'utf8')).find((n) => n.id === 'laptop').crossNode).toBeUndefined();
  });

  it('gives the node the cross-node scope on the cross routes only when granted and multiMachineDrive is on', () => {
    expect(nodes.nodeVerifier(token, ev('/api/hub/nodes'))).toEqual({ kind: 'node', id: 'laptop', scopes: ['node'] });
    nodes.setCrossNode('laptop', true);
    expect(nodes.nodeVerifier(token, ev('/api/hub/nodes')).scopes).toEqual(['node', 'cross-node']);
    expect(nodes.nodeVerifier(token, ev('/api/hub/cross/box/api/sessions')).scopes).toEqual(['node', 'cross-node']);
    expect(nodes.nodeVerifier(token, ev('/api/hub/tunnel')).scopes).toEqual(['node']);
    expect(nodes.nodeVerifier(token, ev('/api/sessions'))).toBeNull();
    expect(nodes.nodeVerifier(token, ev('/n/box/api/sessions'))).toBeNull();
    expect(nodes.nodeVerifier(token, ev('/api/hub/journal'))).toBeNull();
    setFlags({ multiMachine: true, multiMachineDrive: false });
    expect(nodes.nodeVerifier(token, ev('/api/hub/nodes'))).toBeNull();
    setFlags({ multiMachine: true, multiMachineDrive: true });
  });
});

describe('guardDecision and node principals', () => {
  const g = (principal, method, pathname) => auth.guardDecision({ mode: 'tokens', method, pathname, principal });
  const plain = { kind: 'node', id: 'laptop', scopes: ['node'] };
  const granted = { kind: 'node', id: 'laptop', scopes: ['node', 'cross-node'] };

  it('a node without the grant only opens the tunnel', () => {
    expect(g(plain, 'GET', '/api/hub/tunnel').allow).toBe(true);
    expect(g(plain, 'GET', '/api/hub/nodes').allow).toBe(false);
    expect(g(plain, 'GET', '/api/hub/cross/box/api/sessions').allow).toBe(false);
  });

  it('the cross-node scope adds GET /api/hub/nodes and /api/hub/cross/*, nothing else', () => {
    expect(g(granted, 'GET', '/api/hub/nodes').allow).toBe(true);
    expect(g(granted, 'DELETE', '/api/hub/nodes').allow).toBe(false);
    expect(g(granted, 'GET', '/api/hub/cross/box/api/sessions').allow).toBe(true);
    expect(g(granted, 'POST', '/api/hub/cross/box/api/reply').allow).toBe(true);
    for (const p of ['/api/sessions', '/api/hub/journal', '/api/hub/nodes/cross-node', '/api/hub/enroll-codes', '/api/settings', '/api/hub/crossbox']) {
      expect(g(granted, 'GET', p).allow).toBe(false);
      expect(g(granted, 'POST', p).allow).toBe(false);
    }
  });
});

describe('/api/hub/cross and the journal', () => {
  beforeEach(() => journal.clearJournal());

  const event = ({ method = 'GET', machine = 'box', path: p = 'api/sessions', search = '', principal = null, headers = {}, body } = {}) => {
    const url = new URL(`http://hub.test/api/hub/cross/${machine}/${p}${search}`);
    return { url, params: { machine, path: p }, locals: { principal }, request: new Request(url, { method, headers, body }) };
  };
  const transport = (status = 200, payload = { sessions: [] }) => {
    const seen = [];
    return {
      seen,
      transportFor: (id) => (id === 'box' ? { mode: 'tunnel', status: () => 'online', request: async (m, p, o) => { seen.push({ m, p, o }); return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', 'set-cookie': 'x=1' } }); } } : null),
    };
  };

  it('forwards to the machine and journals the call, without query or body', async () => {
    const t = transport();
    const res = await cross.crossRequest(
      event({ method: 'POST', path: 'api/reply', search: '?q=private', headers: { 'content-type': 'application/json', 'x-hooked-caller-key': 'key-1', authorization: 'Bearer hki_x' }, body: JSON.stringify({ id: 's', text: 'my private prompt' }) }),
      { transportFor: t.transportFor, record: journal.recordCall, sessionIdForKey: (k) => (k === 'key-1' ? 'sess-9' : null) },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(t.seen[0].p).toBe('/api/reply?q=private');
    expect(t.seen[0].o.headers.authorization).toBeUndefined();
    const [e] = journal.listJournal();
    expect(e).toMatchObject({ caller: 'hub/sess-9', machine: 'box', method: 'POST', path: '/api/reply', status: 200 });
    expect(JSON.stringify(journal.listJournal())).not.toMatch(/private|key-1/);
  });

  it('a granted node is journaled under its own id; one without the grant is refused (auth off too)', async () => {
    const t = transport();
    const deps = { transportFor: t.transportFor, record: journal.recordCall };
    const ok = await cross.crossRequest(event({ principal: { kind: 'node', id: 'laptop', scopes: ['node', 'cross-node'] }, headers: { 'x-hooked-caller': 'abc' } }), deps);
    expect(ok.status).toBe(200);
    expect(journal.listJournal()[0].caller).toBe('laptop/abc');
    expect((await cross.crossRequest(event({ principal: { kind: 'node', id: 'laptop', scopes: ['node'] } }), deps)).status).toBe(403);
    expect((await cross.crossRequest(event({ headers: { authorization: 'Bearer hkn_whatever' } }), deps)).status).toBe(403);
    expect(t.seen.length).toBe(1);
  });

  it('refuses unknown machines and the machine-registry / credential paths', async () => {
    const t = transport();
    const deps = { transportFor: t.transportFor, record: journal.recordCall };
    expect((await cross.crossRequest(event({ machine: 'ghost' }), deps)).status).toBe(404);
    expect((await cross.crossRequest(event({ path: 'api/auth/tokens' }), deps)).status).toBe(403);
    expect((await cross.crossRequest(event({ path: 'api/hub/nodes' }), deps)).status).toBe(403);
    expect((await cross.crossRequest(event({ path: 'api/node/upstream/nodes' }), deps)).status).toBe(403);
    expect((await cross.crossRequest(event({ path: 'api/../x' }), deps)).status).toBe(403);
    expect((await cross.crossRequest(event({ path: 'other' }), deps)).status).toBe(404);
    expect(t.seen.length).toBe(0);
  });

  it('the journal is a ring of the last 500 calls, newest first', () => {
    for (let i = 0; i < 520; i++) journal.recordCall({ caller: 'hub/-', machine: 'box', method: 'get', path: `/api/x${i}?private=1`, status: 200 });
    const all = journal.listJournal();
    expect(all.length).toBe(journal.JOURNAL_MAX);
    expect(all[0].path).toBe('/api/x519');
    expect(all.at(-1).path).toBe('/api/x20');
    expect(all[0].method).toBe('GET');
    expect(journal.listJournal(3).length).toBe(3);
  });

  it('GET /api/hub/journal is the owner\'s, and 404 while multiMachineDrive is off', async () => {
    journal.recordCall({ caller: 'hub/-', machine: 'box', method: 'GET', path: '/api/sessions', status: 200 });
    const ev = (addr) => ({ url: new URL('http://hub.test/api/hub/journal'), request: new Request('http://hub.test/api/hub/journal'), locals: {}, getClientAddress: () => addr });
    const own = await api.journalGET(ev('127.0.0.1'));
    expect(own.status).toBe(200);
    expect((await own.json()).entries.length).toBe(1);
    expect((await api.journalGET(ev('192.168.1.20'))).status).toBe(403);
    setFlags({ multiMachine: true, multiMachineDrive: false });
    expect((await api.journalGET(ev('127.0.0.1'))).status).toBe(404);
    const xn = await api.crossNodePOST({ ...ev('127.0.0.1'), url: new URL('http://hub.test/api/hub/nodes/cross-node'), request: new Request('http://hub.test/api/hub/nodes/cross-node', { method: 'POST', body: '{"id":"laptop","on":true}' }) });
    expect(xn.status).toBe(404);
    setFlags({ multiMachine: true, multiMachineDrive: true });
  });

  it('POST /api/hub/nodes/cross-node is the owner\'s and toggles the grant', async () => {
    const post = (addr, body) => api.crossNodePOST({ url: new URL('http://hub.test/api/hub/nodes/cross-node'), locals: {}, getClientAddress: () => addr, request: new Request('http://hub.test/api/hub/nodes/cross-node', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    expect((await post('192.168.1.20', { id: 'box', on: true })).status).toBe(403);
    expect((await post('127.0.0.1', { id: 'box', on: 'yes' })).status).toBe(400);
    expect((await post('127.0.0.1', { id: 'ghost', on: true })).status).toBe(404);
    const r = await post('127.0.0.1', { id: 'box', on: true });
    expect(await r.json()).toEqual({ ok: true, id: 'box', crossNode: true });
    const list = await (await api.GET({ url: new URL('http://hub.test/api/hub/nodes'), locals: {}, request: new Request('http://hub.test/api/hub/nodes') })).json();
    expect(list.nodes.find((n) => n.id === 'box').crossNode).toBe(true);
    // a node token without the grant cannot list the machines, even with auth off
    const asNode = await api.GET({ url: new URL('http://hub.test/api/hub/nodes'), locals: { principal: { kind: 'node', id: 'box', scopes: ['node'] } }, request: new Request('http://hub.test/api/hub/nodes') });
    expect(asNode.status).toBe(403);
  });
});
