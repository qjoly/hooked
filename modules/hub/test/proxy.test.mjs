/*
 * /n/<node>/api/… (modules/hub/server/proxy.js): reads forwarded to that machine, writes refused in
 * V1 (the fixture settings have multiMachineDrive off), 404 while the module's flag is off.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { GET, POST, proxyRequest } from '../server/proxy.js';
import * as registry from '#server/sessionSources.js';

afterEach(() => { for (const s of registry.listSessionSources()) registry.unregisterSessionSource(s.id); });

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
  it('answers 404 while the multiMachine flag is off', async () => {
    source();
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
});
