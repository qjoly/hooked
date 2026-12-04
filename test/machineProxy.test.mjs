/*
 * /n/<node>/api/… (server/machineProxy.js): reads forwarded to that machine, writes refused while
 * multiMachineDrive is off (the fixture settings), forwarded once it is on (launching on a machine),
 * 404 for a machine no extension registered.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

// multiMachineDrive on demand, over the fixture settings.
const flags = vi.hoisted(() => ({ drive: false }));
vi.mock('#server/settings.js', async (importOriginal) => {
  const orig = await importOriginal();
  return {
    ...orig,
    readSettings: () => {
      const s = orig.readSettings();
      return flags.drive ? { ...s, featureFlags: { ...(s.featureFlags || {}), multiMachineDrive: true } } : s;
    },
  };
});

import { GET, POST, proxyRequest } from '../server/machineProxy.js';
import * as registry from '#server/sessionSources.js';

afterEach(() => {
  flags.drive = false;
  for (const s of registry.listSessionSources()) registry.unregisterSessionSource(s.id);
});

const event = (method, node, path, search = '', principal = null) => ({
  params: { node, path },
  url: new URL(`http://hub/n/${node}/api/${path}${search}`),
  request: new Request(`http://hub/n/${node}/api/${path}${search}`, { method, body: method === 'GET' ? undefined : '{}' }),
  locals: { principal },
});

function source() {
  const request = vi.fn(async (method, path) => new Response(JSON.stringify({ method, path }), { headers: { 'content-type': 'application/json' } }));
  registry.registerSessionSource('mini', { label: 'mini', list: () => [], status: () => 'online', request });
  return request;
}

describe('per-machine API shim', () => {
  it('answers 404 for a machine no extension registered (the hub extension is off)', async () => {
    expect((await GET(event('GET', 'mini', 'projects'))).status).toBe(404);
    expect((await POST(event('POST', 'mini', 'launch'))).status).toBe(404);
  });

  it('forwards a read to the machine', async () => {
    const request = source();
    const r = await proxyRequest(event('GET', 'mini', 'projects', '?all=1'));
    expect(await r.json()).toEqual({ method: 'GET', path: '/api/projects?all=1' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('refuses writes in V1, unknown machines, credentials and nodes', async () => {
    const request = source();
    expect((await proxyRequest(event('POST', 'mini', 'launch'))).status).toBe(403);
    expect((await proxyRequest(event('GET', 'box', 'projects'))).status).toBe(404);
    expect((await proxyRequest(event('GET', 'mini', 'auth/tokens'))).status).toBe(403);
    expect((await proxyRequest(event('GET', 'mini', 'projects', '', { kind: 'node', id: 'x', scopes: [] }))).status).toBe(403);
    expect(request).not.toHaveBeenCalled();
  });

  it('reads a machine\'s identity, never its node endpoints otherwise', async () => {
    const request = source();
    expect(await (await proxyRequest(event('GET', 'mini', 'node/info'))).json()).toEqual({ method: 'GET', path: '/api/node/info' });
    flags.drive = true;
    expect((await proxyRequest(event('POST', 'mini', 'node/info'))).status).toBe(403);
    expect((await proxyRequest(event('GET', 'mini', 'node/other'))).status).toBe(403);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('forwards writes once multiMachineDrive is on, except what opens a window over there', async () => {
    const request = source();
    flags.drive = true;
    for (const p of ['open-editor', 'open-ghostty', 'pick-folder']) {
      const r = await proxyRequest(event('POST', 'mini', p));
      expect(r.status, p).toBe(403);
      expect((await r.json()).error).toMatch(/not available on machine "mini"/);
    }
    expect(request).not.toHaveBeenCalled();
    expect(await (await proxyRequest(event('POST', 'mini', 'tags'))).json()).toEqual({ method: 'POST', path: '/api/tags' });
  });

  it('says which machine refused when the node itself refuses', async () => {
    registry.registerSessionSource('mini', {
      label: 'Mini', list: () => [], status: () => 'online',
      request: async () => new Response(JSON.stringify({ ok: false, error: 'this node does not allow launch from the hub (hub.json allow.launch)' }), { status: 403, headers: { 'content-type': 'application/json' } }),
    });
    flags.drive = true;
    const r = await proxyRequest(event('POST', 'mini', 'launch'));
    expect(r.status).toBe(403);
    expect((await r.json()).error).toBe('Machine "Mini" refused: this node does not allow launch from the hub (hub.json allow.launch)');
  });
});

describe('launching on a machine (fake transport)', () => {
  it('posts the launch to the machine, then finds the new session in the merged list', async () => {
    const { launchedSession } = await import('#lib/remote.js');
    const sessions = [];
    const bodies = [];
    registry.registerSessionSource('mini', {
      label: 'Mini', list: () => sessions, status: () => 'online',
      request: async (method, path, { body }) => {
        bodies.push([method, path, JSON.parse(Buffer.from(body).toString('utf8'))]);
        sessions.push({ id: 's-new', project: '/srv/app', lastActivity: new Date().toISOString() });
        return new Response(JSON.stringify({ ok: true, sessionId: 's-new', cwd: '/srv/app' }), { headers: { 'content-type': 'application/json' } });
      },
    });
    flags.drive = true;
    const payload = { cwd: '/srv/app', prompt: 'hi', model: 'opus', permissionMode: 'default' };
    const since = Date.now();
    const ev = {
      params: { node: 'mini', path: 'launch' },
      url: new URL('http://hub/n/mini/api/launch'),
      request: new Request('http://hub/n/mini/api/launch', { method: 'POST', body: JSON.stringify(payload), headers: { 'content-type': 'application/json' } }),
      locals: {},
    };
    const res = await proxyRequest(ev);
    expect(await res.json()).toEqual({ ok: true, sessionId: 's-new', cwd: '/srv/app' });
    expect(bodies).toEqual([['POST', '/api/launch', payload]]);
    const merged = registry.mergeRemoteSessions([{ id: 'l-1', project: '/srv/app', lastActivity: new Date().toISOString() }]);
    expect(launchedSession(merged, { node: 'mini', cwd: '/srv/app', since, id: 's-new' })).toMatchObject({ id: 's-new', node: 'mini' });
    // without the id: the newest session of that machine in that folder, never the local one
    expect(launchedSession(merged, { node: 'mini', cwd: '/srv/app', since })).toMatchObject({ id: 's-new' });
    expect(launchedSession(merged, { node: null, cwd: '/srv/app', since })).toMatchObject({ id: 'l-1' });
  });
});
