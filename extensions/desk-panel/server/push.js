/*
 * One socket per configured panel (protocol v1 of hooked panel: hello, then retained `state`
 * keys and one-off `event`s). The session list is polled from this hooked's own API, only while a
 * panel is connected, and pushed when what the panel shows changes.
 */
import os from 'node:os';
import { panelSocketUrl, panelItems, panelState, newlyWaiting } from '../lib/sessions.js';

const POLL_MS = 5_000;
// Resent even when nothing moved, so a panel that missed a frame catches up.
const REFRESH_MS = 60_000;

const host = os.hostname().split('.')[0];
const SOURCE = { id: `hooked-${host.toLowerCase()}`, name: `hooked · ${host}`, kind: 'hooked' };

// Pinned on globalThis: a Vite re-execution must not open a second set of sockets.
const P = (globalThis[Symbol.for('hooked.deskPanel')] ??= { links: new Map(), timer: null, etag: null, last: null, lastSentAt: 0, waiting: null });
let ctx = null;

function useDeskPanelContext(c) { ctx = c; }

class Link {
  constructor(input, url) {
    this.input = input;
    this.url = url;
    this.ws = null;
    this.status = 'connecting';
    this.error = null;
    this.attempt = 0;
    this.retry = null;
    this.closed = false;
    this.open();
  }

  open() {
    if (this.closed) return;
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch (e) {
      this.fail(e.message || String(e));
      return;
    }
    this.ws = ws;
    this.status = 'connecting';
    ws.addEventListener('open', () => {
      this.attempt = 0;
      this.status = 'connected';
      this.error = null;
      this.send({ type: 'hello', protocol: 1, source: SOURCE });
      if (P.last) this.send({ type: 'state', key: 'sessions', value: P.last });
      poll();
    });
    // The panel only sends `welcome` and tap actions, and nothing here offers a tap.
    ws.addEventListener('error', (e) => { this.error = e?.message || 'connection failed'; });
    ws.addEventListener('close', () => {
      if (this.ws === ws) this.fail(this.error || 'closed');
    });
  }

  fail(reason) {
    this.ws = null;
    if (this.closed) return;
    this.status = 'offline';
    this.error = reason;
    const delay = Math.min(60_000, 2_000 * 2 ** Math.min(this.attempt++, 5));
    this.retry = setTimeout(() => this.open(), delay);
    this.retry.unref?.();
  }

  send(msg) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  close() {
    this.closed = true;
    clearTimeout(this.retry);
    try { this.ws?.close(1000); } catch (_) {}
    this.ws = null;
  }
}

const connected = () => [...P.links.values()].filter((l) => l.status === 'connected');

function broadcast(msg) {
  for (const link of connected()) link.send(msg);
}

async function fetchSessions() {
  const token = ctx.internalToken?.();
  const res = await fetch(`http://127.0.0.1:${ctx.port}/api/sessions`, {
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(P.etag ? { 'if-none-match': P.etag } : {}) },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 304) return null;
  if (!res.ok) throw new Error(`GET /api/sessions: ${res.status}`);
  P.etag = res.headers.get('etag');
  return (await res.json()).sessions || [];
}

let polling = false;
async function poll() {
  if (polling || !connected().length) return;
  polling = true;
  try {
    const sessions = await fetchSessions();
    const now = Date.now();
    // A 304 still lets the 12 h cut-off move, so the last list is filtered again.
    if (sessions) P.sessions = sessions;
    if (!P.sessions) return;
    const items = panelItems(P.sessions, ctx.readSessionMeta(), now);
    const value = panelState(items);
    const changed = JSON.stringify(value) !== JSON.stringify(P.last);
    if (changed || now - P.lastSentAt > REFRESH_MS) {
      broadcast({ type: 'state', key: 'sessions', value });
      P.last = value;
      P.lastSentAt = now;
    }
    // The first list after a start is the baseline: no event for what was already waiting.
    if (P.waiting) {
      for (const i of newlyWaiting(P.waiting, items)) broadcast({ type: 'event', name: 'session.waiting', data: { id: i.id, title: i.title, project: i.project } });
    }
    P.waiting = new Set(items.filter((i) => i.needsYou).map((i) => i.id));
  } catch (e) {
    ctx.log(e.message || String(e));
  } finally {
    polling = false;
  }
}

// Opens a socket to every configured panel and closes the others.
function applyPanels(inputs) {
  const wanted = new Map();
  for (const input of inputs || []) {
    const url = panelSocketUrl(input);
    if (url) wanted.set(url, input);
    else ctx.log(`not a panel address: ${input}`);
  }
  for (const [url, link] of P.links) {
    if (!wanted.has(url)) {
      link.close();
      P.links.delete(url);
    }
  }
  for (const [url, input] of wanted) if (!P.links.has(url)) P.links.set(url, new Link(input, url));
  clearInterval(P.timer);
  P.timer = P.links.size ? setInterval(poll, POLL_MS) : null;
  P.timer?.unref?.();
}

function stopPanels() {
  applyPanels([]);
  Object.assign(P, { etag: null, last: null, lastSentAt: 0, waiting: null, sessions: null });
}

function panelsStatus() {
  return [...P.links.values()].map((l) => ({ address: l.input, url: l.url, status: l.status, error: l.status === 'connected' ? null : l.error }));
}

export { useDeskPanelContext, applyPanels, stopPanels, panelsStatus, SOURCE };
