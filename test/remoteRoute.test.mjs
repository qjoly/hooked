/*
 * A hub's request routing (server/remoteRoute.js): which /api requests go to another machine, which
 * are refused, and that everything else stays local. Same cases as the desktop app's
 * (desktop/src/remote.rs tests), plus V1's read-only rule.
 */
import { describe, it, expect, vi } from 'vitest';
import { remoteRouteDecision, routeRemoteRequest, relayResponse, forwardRequestHeaders, mergeMachineMaps, withMergedMap, invalidateMachineMaps } from '../server/remoteRoute.js';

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

  it('sends a PR approval of a remote session to its machine (the approval id names no session)', () => {
    // The card sends the approval id with its session: the wait lives on the session's machine.
    expect(decide('POST', '/api/pr-approval', { op: 'answer', id: 'pr-abc-1', session: 'r-1', decision: 'open' }, { drive: true })).toEqual(FORWARD('mini'));
    expect(decide('GET', '/api/pr-approval/changes?id=pr-abc-1&session=r-3')).toEqual(FORWARD('box'));
    // Without it, the hub answers itself: "no pending pull request approval with this id".
    expect(decide('POST', '/api/pr-approval', { op: 'answer', id: 'pr-abc-1', decision: 'open' }, { drive: true })).toEqual(LOCAL);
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

  it('refuses what opens a window on a machine, keeps its reads local', () => {
    for (const [path, body] of [
      ['/api/open-editor', { id: 'r-1' }],
      ['/api/open-ghostty', { id: 'r-1' }],
    ]) {
      for (const drive of [false, true]) {
        const d = decide('POST', path, body, { drive });
        expect(d).toMatchObject({ action: 'refuse', status: 403 });
        expect(d.error).toContain('mini.lan');
      }
    }
  });

  it('keeps shells machine-bound in V1, forwards them once driving is on', () => {
    // V1: a read stays local (this machine's shells for that session), a write is refused.
    expect(decide('GET', '/api/terminal?sessionId=r-1')).toEqual(LOCAL);
    const v1 = decide('POST', '/api/terminal', { cwd: '/srv', sessionId: 'r-1' });
    expect(v1).toMatchObject({ action: 'refuse', status: 403 });
    expect(v1.error).toMatch(/Not available for a session of machine "mini.lan"/);
    expect(decide('POST', '/api/run-command', { id: 'r-1', command: 'ls' })).toMatchObject({ action: 'refuse', status: 403 });
    // V2: forwarded; the node decides with its hub.json allow.terminal / allow.runCommand.
    expect(decide('GET', '/api/terminal?sessionId=r-1', null, { drive: true })).toEqual(FORWARD('mini'));
    expect(decide('POST', '/api/terminal', { cwd: '/srv', sessionId: 'r-1' }, { drive: true })).toEqual(FORWARD('mini'));
    expect(decide('POST', '/api/run-command', { id: 'r-3', command: 'ls' }, { drive: true })).toEqual(FORWARD('box'));
  });

  it('forwards every session-scoped write once driving is on', () => {
    const writes = [
      ['/api/reply', { id: 'r-1', text: 'hi' }],
      ['/api/reply', { id: 'r-1', selections: [{ multi: false, indices: [0] }] }],
      ['/api/plan', { id: 'r-1', action: 'approve' }],
      ['/api/interrupt', { id: 'r-1' }],
      ['/api/kill', { id: 'r-1' }],
      ['/api/mode', { id: 'r-1', mode: 'plan' }],
      ['/api/model', { id: 'r-1', model: 'opus', effort: 'high' }],
      ['/api/auto-approve', { id: 'r-1', on: true }],
      ['/api/claude', { action: 'restart', id: 'r-1' }],
      ['/api/claude', { action: 'move', id: 'r-1', profile: 'x' }],
      ['/api/launch', { resumeId: 'r-1', prompt: '' }],
      ['/api/fork', { id: 'r-1', forkUuid: 'abcdef12' }],
      ['/api/delete', { id: 'r-1' }],
      ['/api/tags', { id: 'r-1', tags: ['x'] }],
      ['/api/tags', { suggest: 'r-1' }],
      ['/api/session-meta', { id: 'r-1', archived: true }],
      ['/api/session-meta', { op: 'leave', id: 'r-1' }],
      ['/api/review', { id: 'r-1', action: 'comment', thread: {} }],
      ['/api/review', { id: 'r-1', action: 'sent', ids: ['t-1', 't-2'] }],
      ['/api/panel', { op: 'send', session: 'r-1', id: 'panel', value: 1 }],
      ['/api/pr-watch', { op: 'watch', id: 'r-1', url: 'https://github.com/o/r/pull/1' }],
    ];
    for (const [path, body] of writes) {
      expect(decide('POST', path, body, { drive: true }), path).toEqual(FORWARD('mini'));
      expect(decide('POST', path, body, { drive: false }), path).toMatchObject({ action: 'refuse', status: 403 });
    }
  });

  it('routes a bulk body to the one machine of its sessions, refuses a mix', () => {
    const bulk = (ids) => decide('POST', '/api/session-meta', { ids, archived: true }, { drive: true });
    expect(bulk(['r-1', 'r-2'])).toEqual(FORWARD('mini'));
    expect(bulk(['l-1', 'l-2'])).toEqual(LOCAL);
    expect(bulk([])).toEqual(LOCAL);
    for (const ids of [['r-1', 'r-3'], ['r-1', 'l-1'], ['l-1', 'r-3']]) {
      expect(bulk(ids)).toMatchObject({ action: 'refuse', status: 400 });
    }
    // a single key on one machine and ids on another
    expect(decide('POST', '/api/x', { id: 'r-1', ids: ['r-3'] }, { drive: true })).toMatchObject({ action: 'refuse', status: 400 });
    // ids that are not sessions (review thread ids) do not route anything
    expect(decide('POST', '/api/review', { id: 'l-1', action: 'sent', ids: ['t-1'] }, { drive: true })).toEqual(LOCAL);
    // V1 still refuses a bulk write to a machine
    expect(decide('POST', '/api/session-meta', { ids: ['r-1'] })).toMatchObject({ action: 'refuse', status: 403 });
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

describe('refusals and merged maps', () => {
  const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('names the machine when it refuses a forwarded write itself', async () => {
    const sourceRequest = vi.fn(async () => jsonRes({ ok: false, error: 'remote driving is off on this node (feature flag multiMachineDrive)' }, 403));
    const ev = {
      url: new URL('http://hub/api/tags'),
      request: new Request('http://hub/api/tags', { method: 'POST', body: JSON.stringify({ id: 'r-1', tags: ['x'] }), headers: { 'content-type': 'application/json' } }),
      locals: {},
    };
    const res = await routeRemoteRequest(ev, { ownerOf, sourceRequest, labelOf, drive: true });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('Machine "mini.lan" refused: remote driving is off on this node (feature flag multiMachineDrive)');
    expect(ev.locals.remoteNode).toBe('mini');
  });

  it('merges each machine\'s entries for its own sessions only', () => {
    const merged = mergeMachineMaps(
      { 'l-1': ['a'], 'r-1': ['stale'] },
      { mini: { 'r-1': ['b'], 'r-3': ['not mini\'s'], 'l-1': ['no'] }, box: { 'r-3': ['c'] } },
      ownerOf,
    );
    expect(merged).toEqual({ 'l-1': ['a'], 'r-1': ['b'], 'r-3': ['c'] });
  });

  it('answers a forwarded write with the map of every machine', async () => {
    const sourceRequest = vi.fn(async (node) => jsonRes({ tags: node === 'box' ? { 'r-3': ['c'] } : {} }));
    const res = await withMergedMap('/api/tags', jsonRes({ ok: true, tags: { 'r-1': ['x'] } }), 'mini', {
      ownerOf, sourceRequest, nodes: () => ['mini', 'box'], localMap: () => ({ 'l-1': ['a'] }),
    });
    expect(await res.json()).toEqual({ ok: true, tags: { 'l-1': ['a'], 'r-1': ['x'], 'r-3': ['c'] } });
    expect(sourceRequest).toHaveBeenCalledTimes(1);
    expect(sourceRequest.mock.calls[0].slice(0, 3)).toEqual(['box', 'GET', '/api/tags']);
  });

  it('keeps a machine\'s last known map when it does not answer, and leaves other paths alone', async () => {
    const local = () => jsonRes({ meta: { 'l-1': { archived: true } } });
    const deps = (sourceRequest) => ({ ownerOf, sourceRequest, nodes: () => ['box'], localMap: () => ({}) });
    await withMergedMap('/api/session-meta', local(), null, deps(async () => jsonRes({ meta: { 'r-3': { archived: true } } })));
    const res = await withMergedMap('/api/session-meta', local(), null, deps(async () => jsonRes({ ok: false }, 502)));
    expect((await res.json()).meta).toEqual({ 'l-1': { archived: true }, 'r-3': { archived: true } });
    const other = jsonRes({ x: 1 });
    expect(await withMergedMap('/api/sessions', other, null, deps(vi.fn()))).toBe(other);
  });
});

describe('merged maps: cache and validator', () => {
  const ownerOfC = (id) => (id.startsWith('c-') ? 'cache-a' : null);
  const jsonRes2 = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  const local = () => jsonRes2({ tags: { 'l-1': ['a'] } });

  it('asks a quiet machine again only after a tick (at most every 2 s) or after 30 s', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-29T10:00:00Z') });
    try {
      const sourceRequest = vi.fn(async () => jsonRes2({ tags: { 'c-1': ['x'] } }));
      const deps = { ownerOf: ownerOfC, sourceRequest, nodes: () => ['cache-a'], localMap: () => ({}) };
      await withMergedMap('/api/tags', local(), null, deps);
      await withMergedMap('/api/tags', local(), null, deps);
      expect(sourceRequest).toHaveBeenCalledTimes(1); // fresh: served from the cache
      invalidateMachineMaps('cache-a');
      await withMergedMap('/api/tags', local(), null, deps);
      expect(sourceRequest).toHaveBeenCalledTimes(1); // a tick, but under 2 s
      vi.setSystemTime(new Date('2026-11-29T10:00:03Z'));
      await withMergedMap('/api/tags', local(), null, deps);
      expect(sourceRequest).toHaveBeenCalledTimes(2); // tick + 2 s: fetched again
      vi.setSystemTime(new Date('2026-11-29T10:00:20Z'));
      await withMergedMap('/api/tags', local(), null, deps);
      expect(sourceRequest).toHaveBeenCalledTimes(2); // no tick, under 30 s
      vi.setSystemTime(new Date('2026-11-29T10:00:40Z'));
      await withMergedMap('/api/tags', local(), null, deps);
      expect(sourceRequest).toHaveBeenCalledTimes(3); // 30 s old: fetched anyway
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers 304 to a dashboard that already has the merged map', async () => {
    const deps = { ownerOf: () => null, sourceRequest: vi.fn(), nodes: () => [], localMap: () => ({}) };
    const first = await withMergedMap('/api/session-meta', jsonRes2({ meta: { 'l-9': { archived: true } } }), null, deps);
    const etag = first.headers.get('etag');
    expect(etag).toMatch(/^W\/"m/);
    const again = await withMergedMap('/api/session-meta', jsonRes2({ meta: { 'l-9': { archived: true } } }), null, { ...deps, ifNoneMatch: etag });
    expect(again.status).toBe(304);
    const changed = await withMergedMap('/api/session-meta', jsonRes2({ meta: { 'l-9': { archived: false } } }), null, { ...deps, ifNoneMatch: etag });
    expect(changed.status).toBe(200);
  });
});

describe('a hub that is also a node of another hub', () => {
  it('never routes its own hub\'s requests onwards to its machines', async () => {
    const { remoteRouteDecision } = await import('../server/remoteRoute.js');
    const base = { method: 'GET', pathname: '/api/session', query: new URLSearchParams('id=s1'), ownerOf: () => 'c', drive: true };
    expect(remoteRouteDecision(base)).toEqual({ action: 'forward', node: 'c' });
    expect(remoteRouteDecision({ ...base, principal: { kind: 'hub', id: 'a', scopes: [] } })).toEqual({ action: 'local' });
    expect(remoteRouteDecision({ ...base, viaHub: true })).toEqual({ action: 'local' });
  });

  it('refuses its hub the per-machine API', async () => {
    const { proxyRequest } = await import('../server/machineProxy.js');
    const ev = (principal, headers = {}) => ({ params: { node: 'c', path: 'sessions' }, url: new URL('http://b/n/c/api/sessions'), request: new Request('http://b/n/c/api/sessions', { headers }), locals: { principal } });
    expect((await proxyRequest(ev({ kind: 'hub', id: 'a', scopes: [] }))).status).toBe(403);
    expect((await proxyRequest(ev(null, { 'x-hooked-via': 'hub' }))).status).toBe(403);
  });
});
