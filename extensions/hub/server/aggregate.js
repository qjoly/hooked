/*
 * The hub's aggregation: one session source (server/sessionSources.js) per node, fed through the
 * node's transport (extensions/hub/server/nodes.js: transportFor). For each node:
 *
 *   - its `/api/sessions` is cached here: fetched when the node connects, after each tick of its
 *     stream, and on a slow poll as a safety net. Fetches are coalesced (one in flight, at most one
 *     more queued) and ticks debounced. While the node is offline the last list is kept for KEEP_MS
 *     (same rule as the desktop app's remote instances, desktop/src/remote.rs), then dropped;
 *   - its `/api/stream` (SSE) is followed: each message is a tick → refetch, then
 *     notifySourceTick(id) so the dashboards open on the hub refetch theirs. The stream is reopened
 *     when it ends, after a short pause;
 *   - `onNodesChange` adds and removes sources as nodes are declared, connect or go away.
 *
 * The nodes API is a parameter (createAggregator({ nodes })), so tests hand in a fake one; the
 * module's lifecycle (index.js) passes the real one. stop() unregisters every source it registered.
 */
import { core } from './core.js';

const KEEP_MS = 30_000;
const DEBOUNCE_MS = 250;
const RECONNECT_MS = 2_000;
const POLL_MS = 15_000;
const FETCH_TIMEOUT_MS = 10_000;

// Splits an SSE byte stream into messages: → { event, data } per blank-line-terminated block.
// Comments (`: ping`) and fields other than event/data are ignored.
function createSseParser(onMessage) {
  let buf = '';
  let event = '';
  let data = [];
  const line = (l) => {
    if (l === '') {
      if (data.length) onMessage({ event: event || 'message', data: data.join('\n') });
      event = '';
      data = [];
      return;
    }
    if (l.startsWith(':')) return;
    const i = l.indexOf(':');
    const field = i < 0 ? l : l.slice(0, i);
    const value = i < 0 ? '' : l.slice(i + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  };
  return (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.search(/\r\n|\r|\n/)) >= 0) {
      const sep = buf[i] === '\r' && buf[i + 1] === '\n' ? 2 : 1;
      line(buf.slice(0, i));
      buf = buf.slice(i + sep);
    }
  };
}

function createAggregator({
  nodes,
  registry = core(),
  keepMs = KEEP_MS,
  debounceMs = DEBOUNCE_MS,
  reconnectMs = RECONNECT_MS,
  pollMs = POLL_MS,
  fetchTimeoutMs = FETCH_TIMEOUT_MS,
  now = () => Date.now(),
  log = (msg) => console.warn(msg),
} = {}) {
  if (!nodes || typeof nodes.listNodes !== 'function' || typeof nodes.transportFor !== 'function') {
    throw new Error('createAggregator: a nodes API with listNodes() and transportFor() is required');
  }
  const entries = new Map(); // node id → per-node state
  let running = false;
  let offNodes = null;

  const transportOf = (id) => {
    try { return nodes.transportFor(id) || null; } catch (_) { return null; }
  };

  function statusOf(e) {
    const t = transportOf(e.id);
    let st = null;
    try { st = t?.status?.() || null; } catch (_) { st = null; }
    return st || e.node.status || 'offline';
  }

  // The source registered for a node. list() hands the cache while it is fresh enough.
  function sourceFor(e) {
    return {
      label: e.node.label || e.id,
      // A hidden machine stays connected (its API, its status) but lists no session.
      list: () => (!e.node.hidden && e.okAt != null && now() - e.okAt <= keepMs ? e.sessions : []),
      status: () => statusOf(e),
      request: (method, path, opts = {}) => {
        const t = transportOf(e.id);
        if (!t) return Promise.reject(new Error('not connected'));
        return t.request(method, path, opts);
      },
    };
  }

  async function fetchSessions(e) {
    const t = transportOf(e.id);
    if (!t) throw new Error('not connected');
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), fetchTimeoutMs);
    timer.unref?.();
    try {
      const res = await t.request('GET', '/api/sessions', { headers: { accept: 'application/json' }, signal: ac.signal });
      if (!res || !res.ok) throw new Error(`HTTP ${res?.status ?? '?'}`);
      const d = await res.json();
      return Array.isArray(d?.sessions) ? d.sessions : [];
    } finally {
      clearTimeout(timer);
    }
  }

  // Coalesced refetch: one in flight; a request meanwhile queues exactly one more round. `notify`:
  // tell the dashboards once the list is in (a stream tick always does, a poll only on a change).
  function refresh(e, { notify = false } = {}) {
    if (!e.alive) return Promise.resolve();
    e.notifyQueued ||= notify;
    if (e.inflight) { e.queued = true; return e.inflight; }
    e.inflight = (async () => {
      do {
        e.queued = false;
        const wantNotify = e.notifyQueued;
        e.notifyQueued = false;
        let changed = false;
        try {
          const list = await fetchSessions(e);
          if (!e.alive) return;
          const sig = JSON.stringify(list);
          changed = sig !== e.sig || e.okAt == null;
          e.sessions = list;
          e.sig = sig;
          e.okAt = now();
          e.error = null;
          clearTimeout(e.ageTimer);
        } catch (err) {
          if (!e.alive) return;
          if (e.error == null) log(`[hooked] hub: machine ${e.node.label || e.id}: sessions unavailable (${err?.message || err})`);
          e.error = err?.message || String(err);
          scheduleAgeOut(e);
        }
        if (wantNotify || changed) registry.notifySourceTick(e.id);
      } while (e.queued && e.alive);
    })().finally(() => { e.inflight = null; });
    return e.inflight;
  }

  // While a node cannot be read its sessions stay listed for keepMs, then the dashboards are told
  // they are gone (list() stops handing them out by itself).
  function scheduleAgeOut(e) {
    if (e.okAt == null || e.ageTimer) return;
    const left = Math.max(0, e.okAt + keepMs - now()) + 5;
    e.ageTimer = setTimeout(() => {
      e.ageTimer = null;
      if (e.alive && e.okAt != null && now() - e.okAt > keepMs) registry.notifySourceTick(e.id);
    }, left);
    e.ageTimer.unref?.();
  }

  function tickSoon(e) {
    if (!e.alive) return;
    clearTimeout(e.debounce);
    e.debounce = setTimeout(() => { e.debounce = null; refresh(e, { notify: true }); }, debounceMs);
    e.debounce.unref?.();
  }

  // Follows the node's /api/stream while the node is online; reopens it when it ends.
  async function follow(e) {
    if (e.following) return;
    e.following = true;
    try {
      while (e.alive) {
        if (statusOf(e) !== 'online' || !transportOf(e.id)) break;
        const ac = new AbortController();
        e.streamAbort = ac;
        try {
          const res = await transportOf(e.id).request('GET', '/api/stream', { headers: { accept: 'text/event-stream' }, signal: ac.signal });
          if (!res?.ok || !res.body) throw new Error(`HTTP ${res?.status ?? '?'}`);
          // (Re)connected: the list may have moved while we were away.
          refresh(e, { notify: true });
          const parse = createSseParser((m) => { if (m.event === 'message') tickSoon(e); });
          const decoder = new TextDecoder();
          const reader = res.body.getReader();
          e.reader = reader;
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            parse(typeof value === 'string' ? value : decoder.decode(value, { stream: true }));
          }
        } catch (err) {
          if (!e.alive || ac.signal.aborted) break;
          if (e.streamError == null) log(`[hooked] hub: machine ${e.node.label || e.id}: stream lost (${err?.message || err})`);
          e.streamError = err?.message || String(err);
        } finally {
          e.reader = null;
          e.streamAbort = null;
        }
        if (!e.alive) break;
        await new Promise((r) => { e.reconnect = setTimeout(r, reconnectMs); e.reconnect.unref?.(); });
      }
    } finally {
      e.following = false;
    }
  }

  function add(node) {
    const e = {
      id: node.id, node, alive: true, sessions: [], sig: null, okAt: null, error: null,
      inflight: null, queued: false, notifyQueued: false, debounce: null, ageTimer: null,
      following: false, streamAbort: null, reader: null, reconnect: null, streamError: null, poll: null,
      lastStatus: null,
    };
    entries.set(node.id, e);
    registry.registerSessionSource(node.id, sourceFor(e));
    e.poll = setInterval(() => { if (statusOf(e) === 'online') refresh(e); }, pollMs);
    e.poll.unref?.();
    update(e, node);
  }

  // A node's entry changed (label, status, a new transport): re-register on a new label, and on
  // coming online fetch its list and follow its stream.
  function update(e, node) {
    const relabel = (node.label || node.id) !== (e.node.label || e.id);
    const hiddenChanged = !!node.hidden !== !!e.node.hidden;
    e.node = node;
    if (hiddenChanged) registry.notifySourceTick(e.id);
    if (relabel) registry.registerSessionSource(e.id, sourceFor(e));
    const st = statusOf(e);
    const was = e.lastStatus;
    e.lastStatus = st;
    if (st === 'online') {
      if (was !== 'online') { e.streamError = null; refresh(e, { notify: true }); }
      follow(e);
    } else {
      if (was === 'online' || was == null) scheduleAgeOut(e);
      e.streamAbort?.abort();
      if (was !== st && was != null) registry.notifySourceTick(e.id);
    }
  }

  function remove(id) {
    const e = entries.get(id);
    if (!e) return;
    e.alive = false;
    entries.delete(id);
    clearTimeout(e.debounce);
    clearTimeout(e.ageTimer);
    clearTimeout(e.reconnect);
    clearInterval(e.poll);
    e.streamAbort?.abort();
    try { e.reader?.cancel()?.catch?.(() => {}); } catch (_) { /* already closed */ }
    registry.unregisterSessionSource(id);
    registry.notifySourceTick(id);
  }

  function reconcile() {
    if (!running) return;
    let list;
    try { list = nodes.listNodes() || []; } catch (_) { list = []; }
    const seen = new Set();
    for (const n of list) {
      if (!n || typeof n.id !== 'string' || !n.id) continue;
      seen.add(n.id);
      const e = entries.get(n.id);
      if (e) update(e, n); else add(n);
    }
    for (const id of [...entries.keys()]) if (!seen.has(id)) remove(id);
  }

  return {
    start() {
      if (running) return;
      running = true;
      if (typeof nodes.onNodesChange === 'function') offNodes = nodes.onNodesChange(() => reconcile());
      reconcile();
    },
    stop() {
      running = false;
      try { offNodes?.(); } catch (_) { /* ignore */ }
      offNodes = null;
      for (const id of [...entries.keys()]) remove(id);
    },
    // For tests and the Machines page: { id → { sessions, okAt, error } }.
    snapshot() {
      return Object.fromEntries([...entries.values()].map((e) => [e.id, { count: e.sessions.length, okAt: e.okAt, error: e.error }]));
    },
    refreshAll: () => Promise.all([...entries.values()].map((e) => refresh(e))),
  };
}

export { createAggregator, createSseParser, KEEP_MS };
