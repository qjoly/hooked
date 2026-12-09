// Flux temps réel (SSE). Singleton process : un seul jeu de watchers fs + un Set de
// clients SSE, partagés par toutes les requêtes /api/stream. Reprend la logique de
// l'ancien server.js (fs.watch HOOKED_DIR + PROJECTS_DIR récursif, débounce, heartbeat).
import fs from 'node:fs';
import { HOOKED_DIR, PROJECTS_DIR, onShutdown, onPrApprovalChange } from './core.js';
// Straight from its module: tests that mock the core barrel must not lose it.
import { onSourceTick } from '../../../server/sessionSources.js';

const encoder = new TextEncoder();
const TICK = encoder.encode('data: tick\n\n');

// globalThis : survit au rechargement de module (HMR/SSR de Vite en dev) → on ne
// recrée pas les watchers ni le Set de clients à chaque hot-reload.
const g = globalThis;
const state = (g.__hookedLive ??= { clients: new Set(), started: false, debounce: null, watchers: [] });

// A remote machine's sessions changed (server/sessionSources.js, notifySourceTick): an unnamed
// message carrying the node id. Every client takes any `data:` line as a tick (web onmessage, the
// desktop app past its panel/spec payloads, Android), so nothing breaks; a client that cares can read
// the id. Coalesced per node like the local ticks. Re-subscribed on a Vite re-execution.
state.nodeTicks ??= new Map();
// A re-execution of this module (Vite HMR, or a deploy reloading it in a live process) finds the
// previous generation's producers still running (heartbeat, fs watchers, debounce) and `started`
// already true, so ensureStarted() would never recreate them. Stop them: the next addClient()
// restarts them with this generation's code.
if (state.started) stopLive();
state.offSourceTick?.();
state.offSourceTick = onSourceTick((id) => {
  if (state.nodeTicks.has(id)) return;
  const t = setTimeout(() => {
    state.nodeTicks.delete(id);
    const msg = encoder.encode(`data: ${JSON.stringify({ node: id })}\n\n`);
    pushAll(msg);
  }, 250);
  t.unref?.();
  state.nodeTicks.set(id, t);
});

// Clients are sse.js sinks: `send` is false once a client was cut (too far behind) or closed.
function pushAll(msg) {
  for (const c of state.clients) {
    let ok = false;
    try { ok = c.send(msg); } catch (_) {}
    if (!ok) state.clients.delete(c);
  }
}

function broadcast() {
  pushAll(TICK);
}
// pousse à chaque écriture d'évènement de hook (débounce 250 ms) + heartbeat régulier
function pushSoon() {
  clearTimeout(state.debounce);
  state.debounce = setTimeout(broadcast, 250);
}

function ensureStarted() {
  if (state.started) return;
  state.started = true;
  try {
    fs.mkdirSync(HOOKED_DIR, { recursive: true });
    watch(HOOKED_DIR, {});
  } catch (_) {}
  // temps réel sur les updates de Claude : on observe l'arborescence des transcripts
  // (récursif — macOS/Windows) pour pousser dès qu'un message est écrit.
  watch(PROJECTS_DIR, { recursive: true });
  state.beat = setInterval(broadcast, 4000);
  state.beat.unref?.();
  // Pull request approvals: the apps open or close their PR window on the event, and read the
  // session's card again on the tick.
  state.offPr?.();
  state.offPr = onPrApprovalChange((a, closed) => {
    broadcastEvent('prApproval', { prApproval: closed ? { id: a.id, session: a.session, closed: true } : a });
    pushSoon();
  });
  // Ces watchers sont les DEUX handles qui retenaient le processus après un Ctrl+C : adapter-node
  // ferme le listener HTTP mais ne sort jamais, donc un handle non libéré fait vivre le processus
  // pour toujours. Ils sont unref() (comme le heartbeat juste au-dessus) et fermés à l'arrêt.
  onShutdown(stopLive);
}

// fs.watch gardé dans state.watchers et unref() : un watcher référencé retient la boucle
// d'évènements, et ce flux n'est jamais une raison de maintenir le processus en vie.
function watch(dir, opts) {
  try {
    const w = fs.watch(dir, opts, pushSoon);
    w.unref?.();
    state.watchers.push(w);
  } catch (_) {} // dossier absent → le heartbeat couvre
}

// Ferme les watchers et coupe les clients SSE. Sans fermer les clients, les connexions SSE ne
// drainent pas et adapter-node attend son SHUTDOWN_TIMEOUT (30 s) avant de fermer le serveur.
export function stopLive() {
  for (const w of state.watchers.splice(0)) { try { w.close(); } catch (_) {} }
  clearTimeout(state.debounce);
  state.debounce = null;
  clearInterval(state.beat);
  state.beat = null;
  for (const t of state.nodeTicks.values()) clearTimeout(t);
  state.nodeTicks.clear();
  state.offPr?.();
  state.offPr = null;
  for (const c of [...state.clients]) { try { c.close(); } catch (_) {} }
  state.clients.clear();
  state.started = false;
}

// A named event for the open dashboards (e.g. a chart Claude asked to show), next to the ticks.
export function broadcastEvent(name, data) {
  pushAll(encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
}

// Registers an SSE client (an sse.js sink). Starts the watchers with the first client. Returns
// the unregister function (run when the stream ends).
export function addClient(sink) {
  ensureStarted();
  state.clients.add(sink);
  return () => state.clients.delete(sink);
}
