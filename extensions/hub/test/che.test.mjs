/*
 * The Che controller: request validation, the DevWorkspace it builds, the config rules, and the
 * whole loop (create → node online → launch → idle → stop → expiry, failures, garbage collection)
 * against a fake Kubernetes API, a fake node registry and a fake clock.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-che-'));
process.env.HOOKED_DATA_DIR = TMP;
const { installHubContext } = await import('./context.mjs');
const CTX = await installHubContext();
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

const { validateRequest, buildDevWorkspace, projectName, repoProblem, workspacePhase, validateConfig, selectorFor } = await import('../lib/devworkspace.js');
const { createController } = await import('../server/che/workspaces.js');
const { loadConfig, saveConfig, configProblem } = await import('../server/che/config.js');
const { kubeFromEnv } = await import('../server/che/kube.js');
const { hubUrlProblem, isClusterServiceHost } = await import('../lib/hubUrl.js');

describe('requests', () => {
  it('accepts https and ssh remotes, refuses credentials and odd schemes', () => {
    expect(repoProblem('https://github.com/qjoly/hooked.git')).toBeNull();
    expect(repoProblem('git@github.com:qjoly/hooked.git')).toBeNull();
    expect(repoProblem('ssh://git@host/org/repo')).toBeNull();
    expect(repoProblem('https://user:pw@github.com/x/y')).toMatch(/credentials/);
    expect(repoProblem('https://tok@github.com/x/y')).toMatch(/credentials/);
    expect(repoProblem('file:///etc')).toMatch(/not supported/);
    expect(repoProblem('')).toMatch(/required/);
  });

  it('derives the project folder from the repository', () => {
    expect(projectName('https://github.com/qjoly/hooked.git')).toBe('hooked');
    expect(projectName('git@github.com:org/My_Repo.git')).toBe('my-repo');
    expect(projectName('https://x/1abc')).toBe('p-1abc');
  });

  it('validates the whole request', () => {
    expect(validateRequest({ repo: 'https://github.com/a/b', prompt: 'go', branch: 'feat/x', mode: 'plan' }).value)
      .toMatchObject({ repo: 'https://github.com/a/b', project: 'b', branch: 'feat/x', prompt: 'go', mode: 'plan' });
    expect(validateRequest({ repo: 'https://github.com/a/b' }).error).toMatch(/prompt/);
    expect(validateRequest({ repo: 'https://github.com/a/b', prompt: 'x', branch: 'a..b' }).error).toMatch(/branch/);
    expect(validateRequest({ repo: 'https://github.com/a/b', prompt: 'x', mode: 'bypassPermissions' }).error).toMatch(/mode/);
    expect(validateRequest({ repo: 'https://github.com/a/b', prompt: 'x', devfile: 'http://x/devfile.yaml' }).error).toMatch(/https/);
  });
});

describe('the DevWorkspace', () => {
  const cfg = { image: 'img:1', hubUrl: 'http://hooked.ns.svc:4123', hubId: 'abc123', routingClass: 'che', storage: 'per-workspace', memoryLimit: '4Gi', cpuLimit: '2', clusterHttp: true };
  const ws = { id: 'deadbeef', name: 'hooked-deadbeef', nodeId: 'che-deadbeef', code: 'ABCD-EFGH', repo: 'https://github.com/a/b', project: 'b', branch: 'main', devfile: 'https://x/devfile.yaml' };

  it('clones the repo, runs the image, hands over the hub URL and a one-time code', () => {
    const dw = buildDevWorkspace(ws, cfg);
    expect(dw.kind).toBe('DevWorkspace');
    expect(dw.metadata.labels).toEqual({ 'app.kubernetes.io/managed-by': 'hooked', 'hooked.dev/hub': 'abc123', 'hooked.dev/workspace': 'deadbeef' });
    expect(dw.spec.started).toBe(true);
    expect(dw.spec.template.parent).toEqual({ uri: 'https://x/devfile.yaml' });
    expect(dw.spec.template.projects).toEqual([{ name: 'b', git: { remotes: { origin: 'https://github.com/a/b' }, checkoutFrom: { revision: 'main' } } }]);
    const c = dw.spec.template.components[0].container;
    expect(c.image).toBe('img:1');
    const env = Object.fromEntries(c.env.map((e) => [e.name, e.value]));
    expect(env).toMatchObject({ HOOKED_HUB_URL: cfg.hubUrl, HOOKED_NODE_ID: 'che-deadbeef', HOOKED_HUB_ENROLL_CODE: 'ABCD-EFGH', HOOKED_HUB_ALLOW: 'launch', HOOKED_HUB_CLUSTER_HTTP: '1', HOME: '/projects/.home', HOOKED_WORKSPACE_DIR: '/projects/b' });
    expect(JSON.stringify(dw)).not.toMatch(/hkn_/);
    expect(selectorFor('abc123')).toBe('app.kubernetes.io/managed-by=hooked,hooked.dev/hub=abc123');
  });

  it('reads the phase', () => {
    expect(workspacePhase({ status: { phase: 'Running' } }).phase).toBe('running');
    expect(workspacePhase({ status: { phase: 'Failed', message: 'pull' } })).toEqual({ phase: 'failed', message: 'pull' });
    expect(workspacePhase({}).phase).toBe('starting');
  });
});

describe('config', () => {
  const file = path.join(TMP, 'che-test.json');
  beforeEach(() => { try { fs.unlinkSync(file); } catch (_) {} });

  it('defaults, file, then environment; generates a stable hub id', () => {
    const a = loadConfig({ env: {}, file, podNamespace: 'pods' });
    expect(a).toMatchObject({ namespace: 'pods', idleMinutes: 60, onIdle: 'stop', maxWorkspaces: 5, pinned: [] });
    expect(a.hubId).toMatch(/^[a-f0-9]{12}$/);
    expect(saveConfig({ hubUrl: 'http://hooked.ns.svc:4123/', idleMinutes: 30 }, { env: {}, file })).toEqual({ ok: true });
    const b = loadConfig({ env: { HOOKED_CHE_NAMESPACE: 'ws' }, file });
    expect(b).toMatchObject({ namespace: 'ws', hubUrl: 'http://hooked.ns.svc:4123', idleMinutes: 30, hubId: a.hubId, clusterHttp: true, pinned: ['namespace'] });
    expect(saveConfig({ namespace: 'x' }, { env: { HOOKED_CHE_NAMESPACE: 'ws' }, file }).error).toMatch(/environment/);
    expect(saveConfig({ idleMinutes: 1 }, { env: {}, file }).error).toMatch(/idleMinutes/);
    expect(saveConfig({ idleMinutes: '' }, { env: {}, file })).toEqual({ ok: true });
    expect(loadConfig({ env: {}, file }).idleMinutes).toBe(60);
  });

  it('says what is missing', () => {
    // workspaces reach the hub past its ingress: never while authentication is off
    expect(configProblem({ namespace: 'n', hubUrl: 'https://hub.example', image: 'i' }, { authMode: 'off' })).toMatch(/authentication is off/);
    expect(configProblem({ namespace: 'n', hubUrl: 'https://hub.example', image: 'i' })).toMatch(/authentication is off/);
    expect(configProblem({ namespace: '', hubUrl: 'https://h' }, { authMode: 'tokens' })).toMatch(/namespace/);
    expect(configProblem({ namespace: 'n', hubUrl: '' }, { authMode: 'tokens' })).toMatch(/hub URL/);
    expect(configProblem({ namespace: 'n', hubUrl: 'http://10.0.0.1:4123', clusterHttp: false, image: 'i' }, { authMode: 'tokens' })).toMatch(/plain http/);
    expect(configProblem({ namespace: 'n', hubUrl: 'https://hub.example', image: 'i' }, { authMode: 'tokens' })).toBeNull();
    expect(configProblem({ namespace: 'n', hubUrl: 'https://hub.example', image: 'i' }, { authMode: 'login' })).toBeNull();
    expect(validateConfig({ onIdle: 'nuke' }).error).toMatch(/onIdle/);
  });

  it('accepts plain http to a cluster Service only when asked', () => {
    expect(isClusterServiceHost('hooked.ns.svc')).toBe(true);
    expect(isClusterServiceHost('hooked.ns.svc.cluster.local')).toBe(true);
    expect(isClusterServiceHost('evil.com')).toBe(false);
    expect(hubUrlProblem('http://hooked.ns.svc:4123')).toMatch(/plain http/);
    expect(hubUrlProblem('http://hooked.ns.svc:4123', { cluster: true })).toBeNull();
    expect(hubUrlProblem('http://evil.com', { cluster: true })).toMatch(/plain http/);
  });

  it('finds the API server from the environment', () => {
    expect(kubeFromEnv({}, { readFile: () => { throw new Error('no'); } })).toBeNull();
    const k = kubeFromEnv({ KUBERNETES_SERVICE_HOST: '10.0.0.1', KUBERNETES_SERVICE_PORT: '443' }, { readFile: (p) => (p.endsWith('token') ? 'tok' : p.endsWith('namespace') ? 'hooked' : 'CA') });
    expect(k).toMatchObject({ url: 'https://10.0.0.1:443', namespace: 'hooked', ca: 'CA', inCluster: true });
    expect(k.token()).toBe('tok');
    expect(kubeFromEnv({ HOOKED_CHE_KUBE_URL: 'http://127.0.0.1:8001/', HOOKED_CHE_KUBE_TOKEN: 't' }, { readFile: () => { throw new Error('no'); } }).url).toBe('http://127.0.0.1:8001');
  });
});

// ─── the loop ───────────────────────────────────────────────────────────────────────────────

function harness({ cfg: cfgPatch = {} } = {}) {
  const file = path.join(TMP, `records-${Math.random().toString(36).slice(2)}.json`);
  let t = 1_000_000;
  const dws = new Map();      // name → manifest (+ status)
  const calls = [];
  const nodeList = new Map(); // id → { id, status, owner }
  const revoked = [];
  const codes = new Map();
  const launches = [];
  let sessions = [];
  let launchStatus = 200;
  const cfg = { namespace: 'ws', hubId: 'hub1', idleMinutes: 60, onIdle: 'stop', deleteAfterHours: 72, maxWorkspaces: 2, startMinutes: 20, image: 'img', hubUrl: 'http://hooked.ns.svc:4123', clusterHttp: true, problem: null, ...cfgPatch };
  const kube = async (method, p, body) => {
    calls.push([method, p]);
    const m = /devworkspaces(?:\/([^?]+))?(\?.*)?$/.exec(p);
    const name = m && m[1] ? decodeURIComponent(m[1]) : null;
    if (method === 'POST') { dws.set(body.metadata.name, { ...body, status: { phase: 'Starting' } }); return { status: 201, data: body }; }
    if (method === 'GET' && !name) return { status: 200, data: { items: [...dws.values()] } };
    if (method === 'GET') return dws.has(name) ? { status: 200, data: dws.get(name) } : { status: 404, data: { message: 'not found' } };
    if (method === 'DELETE') { const had = dws.delete(name); return { status: had ? 200 : 404, data: {} }; }
    if (method === 'PATCH') { const d = dws.get(name); if (!d) return { status: 404, data: {} }; d.spec.started = body[0].value; d.status = { phase: 'Stopped' }; return { status: 200, data: d }; }
    return { status: 400, data: {} };
  };
  const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  const nodes = {
    listNodes: () => [...nodeList.values()],
    revokeNode: (id) => { revoked.push(id); return nodeList.delete(id); },
    onNodesChange: () => () => {},
    transportFor: (id) => (nodeList.has(id) ? {
      request: async (method, p, init) => {
        if (method === 'POST' && p === '/api/launch') { launches.push({ id, body: JSON.parse(init.body) }); return launchStatus === 200 ? json(200, { ok: true, sessionId: 'sess-1' }) : json(launchStatus, { ok: false, error: 'launch not allowed' }); }
        if (method === 'GET' && p === '/api/sessions') return json(200, { sessions });
        return json(404, {});
      },
    } : null),
  };
  const codeApi = {
    createCode: (o) => { const id = 'c' + codes.size; codes.set(id, o); return { id, code: 'ABCD-EFGH' }; },
    cancelCode: (id) => codes.delete(id),
  };
  const c = createController({ file, config: () => cfg, kube, nodes, codes: codeApi, now: () => t, log: () => {} });
  return {
    c, dws, calls, nodeList, revoked, codes, launches, cfg,
    advance: (ms) => { t += ms; }, now: () => t,
    setSessions: (s) => { sessions = s; }, setLaunchStatus: (s) => { launchStatus = s; },
    join: (id) => nodeList.set(id, { id, status: 'online', owner: 'che' }),
    leave: (id) => { const n = nodeList.get(id); if (n) n.status = 'offline'; },
  };
}

describe('the controller', () => {
  it('creates, launches once the machine joins, stops when idle, deletes after expiry', async () => {
    const h = harness();
    const r = await h.c.create({ repo: 'https://github.com/a/b', prompt: 'fix it', branch: 'main' });
    expect(r.status).toBe(200);
    const w = r.workspace;
    expect(w).toMatchObject({ phase: 'starting', nodeId: expect.stringMatching(/^che-[0-9a-f]{8}$/), repo: 'https://github.com/a/b', nodeStatus: 'gone' });
    expect(w.prompt).toBeUndefined();
    expect([...h.codes.values()][0]).toMatchObject({ nodeId: w.nodeId, owner: 'che' });
    expect(h.dws.size).toBe(1);

    await h.c.tick(); // not online yet
    expect(h.launches).toHaveLength(0);

    h.join(w.nodeId);
    await h.c.tick();
    expect(h.launches).toEqual([{ id: w.nodeId, body: { prompt: 'fix it' } }]);
    let rec = h.c.list()[0];
    expect(rec).toMatchObject({ phase: 'running', sessionId: 'sess-1', nodeStatus: 'online' });
    expect(h.c._load()[0].prompt).toBeUndefined();

    // Busy: stays up.
    h.advance(61 * 60_000);
    h.setSessions([{ id: 'sess-1', state: 'working' }]);
    await h.c.tick();
    expect(h.c.list()[0].phase).toBe('running');

    // Idle for an hour: stopped.
    h.setSessions([{ id: 'sess-1', state: 'idle', lastActivity: new Date(h.now()).toISOString() }]);
    h.advance(61 * 60_000);
    await h.c.tick();
    rec = h.c.list()[0];
    expect(rec.phase).toBe('stopped');
    expect([...h.dws.values()][0].spec.started).toBe(false);

    // Restarted from the Che dashboard: running again.
    await h.c.tick();
    expect(h.c.list()[0].phase).toBe('running');
    h.advance(61 * 60_000);
    await h.c.tick();
    expect(h.c.list()[0].phase).toBe('stopped');

    // Expired: deleted with its machine.
    h.leave(w.nodeId);
    h.advance(73 * 3_600_000);
    await h.c.tick();
    expect(h.c.list()).toEqual([]);
    expect(h.dws.size).toBe(0);
    expect(h.revoked).toContain(w.nodeId);
  });

  it('fails a workspace that never joins, and keeps the record to say why', async () => {
    const h = harness();
    const { workspace: w } = await h.c.create({ repo: 'https://github.com/a/b', prompt: 'x' });
    h.advance(21 * 60_000);
    await h.c.tick();
    const rec = h.c.list()[0];
    expect(rec).toMatchObject({ phase: 'failed', message: expect.stringMatching(/did not join/) });
    expect(h.dws.size).toBe(0);
    expect(h.codes.size).toBe(0);
    h.advance(5 * 60_000);
    await h.c.tick();
    expect(h.c.list()).toHaveLength(1);
    expect(await h.c.remove(w.id)).toBe(true);
    expect(h.c.list()).toEqual([]);
  });

  it('fails on a DevWorkspace failure and on a refused launch', async () => {
    const h = harness();
    const { workspace: a } = await h.c.create({ repo: 'https://github.com/a/b', prompt: 'x' });
    h.dws.get(a.name).status = { phase: 'Failed', message: 'image pull failed' };
    await h.c.tick();
    expect(h.c.list()[0]).toMatchObject({ phase: 'failed', message: 'image pull failed' });

    const { workspace: b } = await h.c.create({ repo: 'https://github.com/a/c', prompt: 'x' });
    h.setLaunchStatus(403);
    h.join(b.nodeId);
    await h.c.tick();
    expect(h.c.list().find((w) => w.id === b.id)).toMatchObject({ phase: 'failed', message: expect.stringMatching(/refused the launch/) });
  });

  it('takes the session a lost launch left instead of launching twice', async () => {
    const h = harness();
    const { workspace: w } = await h.c.create({ repo: 'https://github.com/a/b', prompt: 'x' });
    h.join(w.nodeId);
    h.setLaunchStatus(504); // the workspace launched, but the answer was lost
    await h.c.tick();
    expect(h.c.list()[0]).toMatchObject({ phase: 'starting', message: expect.stringMatching(/retrying/) });
    h.setSessions([{ id: 'sess-lost', state: 'working', lastActivity: new Date().toISOString() }]);
    h.setLaunchStatus(200);
    await h.c.tick();
    expect(h.launches).toHaveLength(1);
    expect(h.c.list()[0]).toMatchObject({ phase: 'running', sessionId: 'sess-lost' });
  });

  it('caps the number of workspaces and needs a configuration', async () => {
    const h = harness();
    await h.c.create({ repo: 'https://github.com/a/b', prompt: 'x' });
    await h.c.create({ repo: 'https://github.com/a/b', prompt: 'x' });
    expect((await h.c.create({ repo: 'https://github.com/a/b', prompt: 'x' })).status).toBe(429);
    const h2 = harness({ cfg: { problem: 'no hub URL' } });
    expect(await h2.c.create({ repo: 'https://github.com/a/b', prompt: 'x' })).toEqual({ status: 409, error: 'no hub URL' });
    expect((await h2.c.create({ repo: 'nope', prompt: 'x' })).status).toBe(400);
  });

  it('drops the record when Kubernetes refuses the DevWorkspace', async () => {
    const h = harness();
    const c = createController({
      file: path.join(TMP, 'refused.json'), config: () => h.cfg, now: () => 0, log: () => {},
      kube: async () => ({ status: 403, data: { message: 'devworkspaces is forbidden' } }),
      nodes: { listNodes: () => [], revokeNode: () => false, onNodesChange: () => () => {}, transportFor: () => null },
      codes: { createCode: () => ({ id: 'c', code: 'ABCD-EFGH' }), cancelCode: () => true },
    });
    const r = await c.create({ repo: 'https://github.com/a/b', prompt: 'x' });
    expect(r).toEqual({ status: 403, error: 'creating the DevWorkspace failed: devworkspaces is forbidden' });
    expect(c.list()).toEqual([]);
  });

  it('collects orphans both ways', async () => {
    const h = harness();
    // A DevWorkspace of this hub without a record.
    h.dws.set('hooked-orphan', { metadata: { name: 'hooked-orphan', labels: {} }, status: {} });
    // A machine the controller made that no record claims.
    h.nodeList.set('che-lost', { id: 'che-lost', status: 'offline', owner: 'che' });
    h.nodeList.set('laptop', { id: 'laptop', status: 'online' });
    // A record whose DevWorkspace vanished.
    const { workspace: w } = await h.c.create({ repo: 'https://github.com/a/b', prompt: 'x' });
    h.join(w.nodeId);
    await h.c.tick();
    h.dws.delete(w.name);
    h.advance(2 * 60_000);
    await h.c.tick();
    expect(h.dws.has('hooked-orphan')).toBe(false);
    expect(h.revoked).toEqual(expect.arrayContaining(['che-lost', w.nodeId]));
    expect(h.revoked).not.toContain('laptop');
    expect(h.c.list()).toEqual([]);
    expect(h.calls.some(([m, p]) => m === 'GET' && p.includes('labelSelector=app.kubernetes.io%2Fmanaged-by%3Dhooked%2Chooked.dev%2Fhub%3Dhub1'))).toBe(true);
  });

  it('deletes instead of stopping with onIdle "delete"', async () => {
    const h = harness({ cfg: { onIdle: 'delete' } });
    const { workspace: w } = await h.c.create({ repo: 'https://github.com/a/b', prompt: 'x' });
    h.join(w.nodeId);
    await h.c.tick();
    h.advance(61 * 60_000);
    await h.c.tick();
    expect(h.c.list()).toEqual([]);
    expect(h.dws.size).toBe(0);
    expect(h.revoked).toContain(w.nodeId);
  });
});
