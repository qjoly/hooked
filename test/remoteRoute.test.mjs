/*
 * A hub's request routing (server/remoteRoute.js): which /api requests go to another machine, which
 * are refused, and that everything else stays local. Same cases as the desktop app's
 * (desktop/src/remote.rs tests), plus V1's read-only rule.
 */
import { describe, it, expect, vi } from 'vitest';
import { remoteRouteDecision, routeRemoteRequest, relayResponse, forwardRequestHeaders } from '../server/remoteRoute.js';

const OWNERS = { 'r-1': 'mini', 'r-2': 'mini', 'r-3': 'box' };
const ownerOf = (id) => OWNERS[id] ?? null;
const labelOf = (n) => ({ mini: 'mini.lan', box: 'box' }[n]);

function decide(method, url, body = null, extra = {}) {
  const u = new URL(url, 'http://hub');
  return remoteRouteDecision({ method, pathname: u.pathname, query: u.searchParams, body, ownerOf, labelOf, ...extra });
}
const FORWARD = (node) => ({ action: 'forward', node });
const LOCAL = { action: 'local' };

describe('remoteRouteDecision', () => {
  it('sends a read that names a remote session to its machine', () => {
    expect(decide('GET', '/api/session?id=r-1')).toEqual(FORWARD('mini'));
    expect(decide('GET', '/api/user-file?session=r-3&agent=&path=%2Fx')).toEqual(FORWARD('box'));
    expect(decide('GET', '/api/session/stream?id=r-1')).toEqual(FORWARD('mini'));
    expect(decide('HEAD', '/api/session/vcs-diff?sessionId=r-3')).toEqual(FORWARD('box'));
  });

  it('keeps local and session-less requests local', () => {
    expect(decide('GET', '/api/session?id=l-1')).toEqual(LOCAL);
    expect(decide('GET', '/api/sessions')).toEqual(LOCAL);
    expect(decide('GET', '/api/stats?range=7d')).toEqual(LOCAL);
    expect(decide('POST', '/api/launch', { cwd: '/x', prompt: 'p', groupWith: 'r-1' }, { drive: true })).toEqual(LOCAL);
    // a terminal id is not a session id
    expect(decide('POST', '/api/terminal/input', { id: 't-9', data: 'ls' }, { drive: true })).toEqual(LOCAL);
    // not the API
    expect(decide('GET', '/session?id=r-1')).toEqual(LOCAL);
  });

  it('never routes the hub\'s own credentials and registry, nor a node\'s calls', () => {
    expect(decide('DELETE', '/api/auth/tokens?id=r-1', null, { drive: true })).toEqual(LOCAL);
    expect(decide('GET', '/api/hub/nodes?id=r-1')).toEqual(LOCAL);
    expect(decide('GET', '/api/node/info?id=r-1')).toEqual(LOCAL);
    expect(decide('GET', '/api/session?id=r-1', null, { principal: { kind: 'node', id: 'mini', scopes: [] } })).toEqual(LOCAL);
    expect(decide('GET', '/api/session?id=r-1', null, { principal: { kind: 'user', id: 'owner', scopes: [] } })).toEqual(FORWARD('mini'));
  });

  it('is read-only in V1: a write to a remote session is refused until multiMachineDrive', () => {
    const d = decide('POST', '/api/reply', { id: 'r-1', text: 'hi' });
    expect(d).toMatchObject({ action: 'refuse', status: 403 });
    expect(d.error).toMatch(/read-only until multiMachineDrive/);
    expect(d.error).toContain('mini.lan');
    expect(decide('POST', '/api/reply', { id: 'r-3', text: 'go' }, { drive: true })).toEqual(FORWARD('box'));
    expect(decide('POST', '/api/launch', { resumeId: 'r-1', prompt: '' }, { drive: true })).toEqual(FORWARD('mini'));
    expect(decide('POST', '/api/tags', { id: 'r-1', tags: ['x'] }, { drive: () => true })).toEqual(FORWARD('mini'));
    expect(decide('DELETE', '/api/session?id=r-1')).toMatchObject({ action: 'refuse', status: 403 });
  });

  it('asks the drive flag only for a write to a remote session', () => {
    const drive = vi.fn(() => false);
    decide('GET', '/api/session?id=r-1', null, { drive });
    decide('POST', '/api/reply', { id: 'l-1' }, { drive });
    expect(drive).not.toHaveBeenCalled();
    decide('POST', '/api/reply', { id: 'r-1' }, { drive });
    expect(drive).toHaveBeenCalledTimes(1);
  });

  it('refuses what is bound to a machine, keeps its reads local', () => {
    for (const [path, body] of [
      ['/api/terminal', { cwd: '/srv', sessionId: 'r-1' }],
      ['/api/open-editor', { id: 'r-1' }],
      ['/api/open-ghostty', { id: 'r-1' }],
    ]) {
      const d = decide('POST', path, body, { drive: true });
      expect(d).toMatchObject({ action: 'refuse', status: 403 });
      expect(d.error).toContain('mini.lan');
    }
    expect(decide('GET', '/api/terminal?sessionId=r-1')).toEqual(LOCAL);
  });

  it('refuses a group spanning two machines', () => {
    const join = (id, target) => decide('POST', '/api/session-meta', { op: 'join', id, target }, { drive: true });
    expect(join('r-1', 'r-2')).toEqual(FORWARD('mini'));
    expect(join('l-1', 'l-2')).toEqual(LOCAL);
    for (const [a, b] of [['l-1', 'r-1'], ['r-1', 'l-1'], ['r-1', 'r-3']]) {
      expect(join(a, b)).toMatchObject({ action: 'refuse', status: 400 });
    }
  });
});

describe('routeRemoteRequest', () => {
  const event = (method, url, { body, headers = {}, principal = null } = {}) => ({
    url: new URL(url, 'http://hub'),
    request: new Request(new URL(url, 'http://hub'), { method, body, headers }),
    locals: { principal },
  });

  it('serves locally (null) and leaves the body readable', async () => {
    const sourceRequest = vi.fn();
    const ev = event('POST', '/api/reply', { body: JSON.stringify({ id: 'l-1', text: 'x' }), headers: { 'content-type': 'application/json' } });
    expect(await routeRemoteRequest(ev, { ownerOf, sourceRequest, labelOf, drive: true })).toBeNull();
    expect(await ev.request.json()).toEqual({ id: 'l-1', text: 'x' });
    expect(sourceRequest).not.toHaveBeenCalled();
  });

  it('forwards a read and streams the answer back, without the hub\'s credentials', async () => {
    const sourceRequest = vi.fn(async () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json', 'content-length': '11', connection: 'keep-alive' } }));
    const ev = event('GET', '/api/session?id=r-1&since=4', { headers: { cookie: 'hooked_session=x', authorization: 'Bearer t', 'if-none-match': '"e"', accept: 'application/json' } });
    const res = await routeRemoteRequest(ev, { ownerOf, sourceRequest, labelOf, drive: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get('connection')).toBeNull();
    const [node, method, path, opts] = sourceRequest.mock.calls[0];
    expect([node, method, path]).toEqual(['mini', 'GET', '/api/session?id=r-1&since=4']);
    expect(opts.headers).toEqual({ accept: 'application/json', 'if-none-match': '"e"' });
    expect(opts.body).toBeUndefined();
  });

  it('forwards a write with its body when driving is on, refuses it otherwise', async () => {
    const sourceRequest = vi.fn(async () => new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }));
    const mk = () => event('POST', '/api/reply', { body: JSON.stringify({ id: 'r-3', text: 'go' }), headers: { 'content-type': 'application/json' } });
    const refused = await routeRemoteRequest(mk(), { ownerOf, sourceRequest, labelOf, drive: false });
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toMatch(/read-only/);
    expect(sourceRequest).not.toHaveBeenCalled();
    await routeRemoteRequest(mk(), { ownerOf, sourceRequest, labelOf, drive: true });
    expect(sourceRequest.mock.calls[0][3].body).toBe(JSON.stringify({ id: 'r-3', text: 'go' }));
  });

  it('relays an unreachable machine as the registry answers it (502), never a local 404', async () => {
    const sourceRequest = vi.fn(async () => new Response(JSON.stringify({ ok: false, error: 'machine mini.lan is unreachable' }), { status: 502 }));
    const res = await routeRemoteRequest(event('GET', '/api/session?id=r-1'), { ownerOf, sourceRequest, labelOf });
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe('machine mini.lan is unreachable');
  });
});

describe('relay helpers', () => {
  it('passes a 304 through with no body', () => {
    const r = relayResponse(new Response(null, { status: 304, headers: { etag: '"x"' } }));
    expect(r.status).toBe(304);
    expect(r.headers.get('etag')).toBe('"x"');
  });
  it('forwards only negotiation headers', () => {
    expect(forwardRequestHeaders(new Headers({ cookie: 'a', 'accept-encoding': 'gzip', accept: 'text/event-stream', 'last-event-id': '3' })))
      .toEqual({ accept: 'text/event-stream', 'last-event-id': '3' });
  });
});
