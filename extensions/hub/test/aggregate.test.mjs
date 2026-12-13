/*
 * The hub's aggregation (extensions/hub/server/aggregate.js) against a fake nodes API: a node's
 * sessions land in GET /api/sessions through the session-source registry, each tick of its stream
 * refetches them and wakes the dashboards, an offline node keeps its list for a while, and stop()
 * leaves no source behind. Also: with no source, /api/sessions is the local list as is.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createAggregator, createSseParser } from '../server/aggregate.js';
import * as registry from '#server/sessionSources.js';
import lifecycle from '../server/index.js';
import * as realNodes from '../server/nodes.js';
const { installHubContext } = await import('./context.mjs');
const CTX = await installHubContext();

const wait = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 1000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await wait(5);
  }
}

// A transport whose /api/sessions answers `state.sessions` and whose /api/stream is an SSE body the
// test pushes into.
function fakeTransport(state) {
  const streams = [];
  return {
    streams,
    calls: [],
    status: () => state.status,
    async request(method, path, { signal } = {}) {
      this.calls.push(`${method} ${path}`);
      if (state.fail) throw new Error('connection refused');
      if (path === '/api/sessions') {
        return new Response(JSON.stringify({ sessions: state.sessions, now: 'x' }), { headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/stream') {
        let ctl;
        const body = new ReadableStream({ start(c) { ctl = c; } });
        const enc = new TextEncoder();
        const s = { push: (t) => ctl.enqueue(enc.encode(t)), end: () => ctl.close() };
        signal?.addEventListener('abort', () => { try { ctl.error(new DOMException('aborted', 'AbortError')); } catch (_) {} });
        streams.push(s);
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({ path }), { headers: { 'content-type': 'application/json' } });
    },
  };
}

function fakeNodes(list) {
  const listeners = new Set();
  const transports = new Map();
  return {
    list,
    transports,
    startNodes: vi.fn(),
    stopNodes: vi.fn(),
    listNodes: () => list.map((n) => ({ ...n })),
    transportFor: (id) => transports.get(id) || null,
    onNodesChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    emit() { for (const fn of listeners) fn(); },
    listeners,
  };
}

let agg = null;
let offTick = null;
afterEach(() => {
  agg?.stop();
  agg = null;
  offTick?.();
  offTick = null;
  for (const s of registry.listSessionSources()) registry.unregisterSessionSource(s.id);
});

function setup({ status = 'online', sessions = [{ id: 'r-1', title: 'remote one' }], ...opts } = {}) {
  const state = { status, sessions, fail: false };
  const nodes = fakeNodes([{ id: 'mini', label: 'mini.lan', mode: 'tunnel', status, lastSeen: null, version: '1' }]);
  const t = fakeTransport(state);
  nodes.transports.set('mini', t);
  const ticks = [];
  offTick = registry.onSourceTick((id) => ticks.push(id));
  agg = createAggregator({ nodes, debounceMs: 5, reconnectMs: 10, log: () => {}, ...opts });
  return { state, nodes, t, ticks };
}

describe('SSE parser', () => {
  it('splits messages across chunks and line endings, ignores comments', () => {
    const got = [];
    const parse = createSseParser((m) => got.push(m));
    parse('data: ti');
    parse('ck\n\n: ping\n\nevent: chart\ndata: {"a":1}\r\n\r\ndata: {"node":"x"}\n');
    parse('\n');
    expect(got).toEqual([
      { event: 'message', data: 'tick' },
      { event: 'chart', data: '{"a":1}' },
      { event: 'message', data: '{"node":"x"}' },
    ]);
  });
});

describe('aggregation', () => {
  it('registers a source per node and serves its cached sessions, stamped', async () => {
    const { t } = setup();
    agg.start();
    expect(registry.hasSessionSources()).toBe(true);
    await until(() => registry.remoteSessions().length === 1);
    expect(registry.mergeRemoteSessions([{ id: 'l-1' }])).toEqual([
      { id: 'l-1' },
      { id: 'r-1', title: 'remote one', node: 'mini', nodeLabel: 'mini.lan' },
    ]);
    expect(registry.ownerOf('r-1')).toBe('mini');
    expect(t.calls).toContain('GET /api/sessions');
    // requests go through the transport
    const r = await registry.sourceRequest('mini', 'GET', '/api/session?id=r-1');
    expect(await r.json()).toEqual({ path: '/api/session?id=r-1' });
  });

  it('lists no session of a hidden machine, wakes the dashboards on the change, and lists them again', async () => {
    const { nodes, ticks } = setup();
    agg.start();
    await until(() => registry.remoteSessions().length === 1);
    ticks.length = 0;
    nodes.list[0].hidden = true;
    nodes.emit();
    await until(() => registry.remoteSessions().length === 0);
    expect(ticks).toContain('mini');
    expect(registry.listSessionSources()[0].status).toBe('online'); // still connected
    delete nodes.list[0].hidden;
    nodes.emit();
    await until(() => registry.remoteSessions().length === 1);
  });

  it('refetches on each stream tick and wakes the dashboards', async () => {
    const { state, t, ticks } = setup();
    agg.start();
    await until(() => t.streams.length === 1 && registry.remoteSessions().length === 1);
    ticks.length = 0;
    const fetches = () => t.calls.filter((c) => c === 'GET /api/sessions').length;
    const before = fetches();
    state.sessions = [{ id: 'r-1' }, { id: 'r-2' }];
    t.streams[0].push('data: tick\n\n');
    await until(() => registry.remoteSessions().length === 2);
    expect(fetches()).toBe(before + 1);
    await until(() => ticks.includes('mini'));
    // named events are not ticks; a burst of ticks is coalesced
    ticks.length = 0;
    t.streams[0].push('event: chart\ndata: {}\n\n');
    for (let i = 0; i < 5; i++) t.streams[0].push('data: tick\n\n');
    await until(() => ticks.length >= 1);
    await wait(30);
    expect(fetches()).toBeLessThanOrEqual(before + 3);
  });

  it('reopens the stream when it ends', async () => {
    const { t } = setup();
    agg.start();
    await until(() => t.streams.length === 1);
    t.streams[0].end();
    await until(() => t.streams.length === 2);
  });

  it('keeps an offline node\'s list for a while, then drops it', async () => {
    let clock = 1000;
    const { state, nodes, ticks } = setup({ now: () => clock, keepMs: 50 });
    agg.start();
    await until(() => registry.remoteSessions().length === 1);
    state.status = 'offline';
    nodes.list[0].status = 'offline';
    nodes.emit();
    expect(registry.mergeRemoteSessions([])).toHaveLength(1);
    expect(registry.ownerOf('r-1')).toBe('mini');
    const r = await registry.sourceRequest('mini', 'GET', '/api/session?id=r-1');
    expect(r.status).toBe(502);
    expect((await r.json()).error).toBe('machine mini.lan is unreachable');
    clock += 100;
    expect(registry.mergeRemoteSessions([])).toEqual([]);
    // the dashboards are told once the list aged out
    ticks.length = 0;
    await until(() => ticks.includes('mini'), 500);
  });

  it('follows onNodesChange: adds, relabels and removes sources', async () => {
    const { nodes } = setup();
    agg.start();
    const t2 = fakeTransport({ status: 'online', sessions: [{ id: 'b-1' }] });
    nodes.transports.set('box', t2);
    nodes.list.push({ id: 'box', label: 'box', mode: 'direct', status: 'online' });
    nodes.emit();
    expect(registry.listSessionSources().map((s) => s.id)).toEqual(['mini', 'box']);
    await until(() => registry.remoteSessions().some((s) => s.id === 'b-1'));
    nodes.list[1].label = 'big box';
    nodes.emit();
    expect(registry.listSessionSources().find((s) => s.id === 'box').label).toBe('big box');
    nodes.list.splice(0, 1);
    nodes.emit();
    expect(registry.listSessionSources().map((s) => s.id)).toEqual(['box']);
  });

  it('stop() unregisters everything and closes the streams', async () => {
    const { t, nodes } = setup();
    agg.start();
    await until(() => t.streams.length === 1);
    agg.stop();
    agg = null;
    expect(registry.hasSessionSources()).toBe(false);
    expect(registry.ownerOf('r-1')).toBeNull();
    expect(nodes.listeners.size).toBe(0);
  });

  it('an unreachable transport lists nothing and does not throw', async () => {
    const { state } = setup();
    state.fail = true;
    agg.start();
    await wait(30);
    expect(registry.remoteSessions()).toEqual([]);
  });
});

describe('hub lifecycle', () => {
  it('starts the node registry then the aggregation (one source per machine), and stops both', async () => {
    realNodes.addNode({ id: 'mini', label: 'mini' });
    lifecycle.start(CTX);
    expect(realNodes.nodesRunning()).toBe(true);
    expect(registry.listSessionSources().map((s) => s.id)).toEqual(['mini']);
    lifecycle.stop();
    expect(realNodes.nodesRunning()).toBe(false);
    expect(registry.hasSessionSources()).toBe(false);
    realNodes.revokeNode('mini');
  });
});

describe('GET /api/sessions without a source', () => {
  it('is the local list itself', async () => {
    const local = [{ id: 'a' }];
    expect(registry.hasSessionSources()).toBe(false);
    expect(registry.mergeRemoteSessions(local)).toBe(local);
  });
});
