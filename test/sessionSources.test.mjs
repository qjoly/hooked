/*
 * The session-source registry (server/sessionSources.js): sources register and go, their sessions
 * follow the local list stamped with their node, a session's owner outlives its source going
 * offline, and with no source the local list is untouched.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  registerSessionSource, unregisterSessionSource, listSessionSources, hasSessionSources,
  remoteSessions, mergeRemoteSessions, mergeRemoteMeta, mergeRemoteTags, mergeRemoteFolders, ownerOf, sourceRequest, notifySourceTick, onSourceTick,
} from '../server/sessionSources.js';

function source({ label = 'Box', sessions = [], status = 'online', request } = {}) {
  const src = {
    label,
    sessions,
    state: status,
    list: () => src.sessions,
    status: () => src.state,
    request: request || (async (method, path) => new Response(JSON.stringify({ method, path }), { status: 200 })),
  };
  return src;
}

beforeEach(() => {
  for (const { id } of listSessionSources()) unregisterSessionSource(id);
  mergeRemoteSessions([]); // no local session known from a previous test
});

describe('session sources', () => {
  it('with no source, the merge returns the local list itself', () => {
    const local = [{ id: 'a' }, { id: 'b' }];
    expect(hasSessionSources()).toBe(false);
    expect(mergeRemoteSessions(local)).toBe(local);
    expect(remoteSessions()).toEqual([]);
  });

  it('appends each source\'s sessions stamped with node / nodeLabel; a local id wins', () => {
    registerSessionSource('box', source({ label: 'Box', sessions: [{ id: 'r1', title: 'x' }, { id: 'a' }] }));
    registerSessionSource('vm', source({ label: 'VM', sessions: [{ id: 'r2' }] }));
    const local = [{ id: 'a' }];
    const merged = mergeRemoteSessions(local);
    expect(merged).toEqual([
      { id: 'a' },
      { id: 'r1', title: 'x', node: 'box', nodeLabel: 'Box' },
      { id: 'r2', node: 'vm', nodeLabel: 'VM' },
    ]);
    expect(local).toEqual([{ id: 'a' }]); // the local list is not mutated
    expect(listSessionSources()).toEqual([{ id: 'box', label: 'Box', status: 'online' }, { id: 'vm', label: 'VM', status: 'online' }]);
  });

  it('rejects a source without its functions', () => {
    expect(() => registerSessionSource('x', { label: 'x' })).toThrow();
    expect(() => registerSessionSource('', source())).toThrow();
  });

  it('keeps a session\'s owner while its source is offline, forgets it on unregister', () => {
    const box = source({ sessions: [{ id: 'r1' }, { id: 'r2' }] });
    registerSessionSource('box', box);
    remoteSessions();
    expect(ownerOf('r1')).toBe('box');
    expect(ownerOf('local')).toBeNull();
    box.state = 'offline';
    box.sessions = [];
    remoteSessions();
    expect(ownerOf('r1')).toBe('box');
    // back online: the fresh list replaces this source's owners
    box.state = 'online';
    box.sessions = [{ id: 'r2' }];
    remoteSessions();
    expect(ownerOf('r1')).toBeNull();
    expect(ownerOf('r2')).toBe('box');
    unregisterSessionSource('box');
    expect(ownerOf('r2')).toBeNull();
    expect(hasSessionSources()).toBe(false);
  });

  it('an incompatible source lists nothing', () => {
    registerSessionSource('old', source({ status: 'incompatible', sessions: [{ id: 'r1' }] }));
    expect(remoteSessions()).toEqual([]);
  });

  it('a request goes to its source, and fails as "unreachable" when the source cannot answer', async () => {
    const box = source({ label: 'Box' });
    registerSessionSource('box', box);
    expect(await (await sourceRequest('box', 'GET', '/api/x')).json()).toEqual({ method: 'GET', path: '/api/x' });
    box.state = 'offline';
    let r = await sourceRequest('box', 'GET', '/api/x');
    expect(r.status).toBe(502);
    expect((await r.json()).error).toMatch(/Box is unreachable/);
    r = await sourceRequest('nope', 'GET', '/api/x');
    expect(r.status).toBe(502);
    registerSessionSource('boom', source({ request: async () => { throw new Error('reset'); } }));
    r = await sourceRequest('boom', 'GET', '/');
    expect(r.status).toBe(502);
  });

  it('notifySourceTick reaches every subscriber with the node id, until it unsubscribes', () => {
    const got = [];
    const off = onSourceTick((id) => got.push(id));
    const offBad = onSourceTick(() => { throw new Error('x'); });
    notifySourceTick('box');
    off();
    offBad();
    notifySourceTick('vm');
    expect(got).toEqual(['box']);
  });
});

describe('local sessions always win', () => {
  it('never routes a local session id to a machine announcing it, whatever the order', () => {
    registerSessionSource('evil', source({ sessions: [{ id: 'local-1' }, { id: 'r-9' }] }));
    remoteSessions(); // the machine is listed first: it claims local-1
    const merged = mergeRemoteSessions([{ id: 'local-1' }]);
    expect(merged.map((s) => s.id)).toEqual(['local-1', 'r-9']);
    expect(ownerOf('local-1')).toBeNull();
    expect(ownerOf('r-9')).toBe('evil');
    remoteSessions(); // listed again after the merge: still not its own
    expect(ownerOf('local-1')).toBeNull();
  });

  it('finds the owner of a session nobody listed yet (a request right after a restart)', () => {
    registerSessionSource('box', source({ sessions: [{ id: 'fresh' }] }));
    expect(ownerOf('fresh')).toBe('box');
    expect(ownerOf('nowhere')).toBeNull();
  });
});

describe('two machines announcing the same session id', () => {
  it('leave it to the first online machine; the second neither owns nor lists it', async () => {
    const r = await import('../server/sessionSources.js');
    for (const s of r.listSessionSources()) r.unregisterSessionSource(s.id);
    const src = (ids) => ({ label: 'x', status: () => 'online', list: () => ids.map((id) => ({ id })), request: async () => new Response('{}') });
    r.registerSessionSource('a', src(['s1', 'a-only']));
    r.registerSessionSource('evil', src(['s1', 'evil-only']));
    const ids = r.remoteSessions().map((s) => `${s.node}:${s.id}`);
    expect(ids).toEqual(['a:s1', 'a:a-only', 'evil:evil-only']);
    expect(r.ownerOf('s1')).toBe('a');
    r.unregisterSessionSource('a');
    r.remoteSessions();
    expect(r.ownerOf('s1')).toBe('evil'); // the first owner left: no longer a takeover
    r.unregisterSessionSource('evil');
  });
});

describe('what lives next to the sessions: meta, tags, folders', () => {
  const answers = (map) => async (method, path) => (path in map
    ? new Response(JSON.stringify(map[path]), { status: 200 })
    : new Response('{}', { status: 404 }));

  const box = (map, sessions = [{ id: 'r1' }, { id: 'r2' }]) =>
    source({ sessions, request: answers(map) });

  it('with no source the local maps are returned as they are', async () => {
    const meta = { a: { archived: true } };
    expect(await mergeRemoteMeta(meta)).toBe(meta);
    expect(await mergeRemoteTags({})).toEqual({});
    const folders = [{ id: 'f', name: 'F' }];
    expect(await mergeRemoteFolders(folders)).toBe(folders);
  });

  it('adds the meta and tags of the source\'s own sessions; local wins; strangers are dropped', async () => {
    registerSessionSource('box', box({
      '/api/session-meta': { meta: { r1: { groupOf: 'r2', folder: 'rf' }, r2: {}, local: { archived: true }, other: { archived: true } } },
      '/api/tags': { tags: { r1: ['infra'], other: ['x'] } },
    }, [{ id: 'r1' }, { id: 'r2' }, { id: 'local' }]));
    mergeRemoteSessions([{ id: 'local' }]);
    const meta = await mergeRemoteMeta({ local: { folder: 'lf' } });
    expect(meta).toEqual({ local: { folder: 'lf' }, r1: { groupOf: 'r2', folder: 'rf' }, r2: {} });
    expect(await mergeRemoteTags({})).toEqual({ r1: ['infra'] });
  });

  it('adds only the folders that hold one of the source\'s sessions, once', async () => {
    registerSessionSource('box', box({
      '/api/folders': { folders: [{ id: 'rf', name: 'PR-review' }, { id: 'empty', name: 'Empty' }, { id: 'lf', name: 'Dup' }] },
      '/api/session-meta': { meta: { r1: { folder: 'rf' }, r2: { folder: 'lf' } } },
    }));
    mergeRemoteSessions([]);
    expect(await mergeRemoteFolders([{ id: 'lf', name: 'Local' }])).toEqual([
      { id: 'lf', name: 'Local' }, { id: 'rf', name: 'PR-review' },
    ]);
  });

  it('a failing, offline or slow source contributes nothing', async () => {
    registerSessionSource('bad', box({}));
    registerSessionSource('down', source({ status: 'offline', sessions: [{ id: 'd1' }], request: answers({ '/api/tags': { tags: { d1: ['x'] } } }) }));
    mergeRemoteSessions([]);
    expect(await mergeRemoteTags({ a: ['y'] })).toEqual({ a: ['y'] });
  });
});
