// Flux temps réel (SSE). Singleton process : un seul jeu de watchers fs + un Set de
// clients SSE, partagés par toutes les requêtes /api/stream. Reprend la logique de
// l'ancien server.js (fs.watch HOOKED_DIR + PROJECTS_DIR récursif, débounce, heartbeat).
import fs from 'node:fs';
import { HOOKED_DIR, PROJECTS_DIR, USER_THEME_FILE, onShutdown, onPrApprovalChange } from './core.js';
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
state.offSourceTick?.();
state.offSourceTick = onSourceTick((id) => {
  if (state.nodeTicks.has(id)) return;
  const t = setTimeout(() => {
    state.nodeTicks.delete(id);
    const msg = encoder.encode(`data: ${JSON.stringify({ node: id })}\n\n`);
    for (const c of state.clients) {
      try { c.enqueue(msg); } catch (_) { state.clients.delete(c); }
    }
  }, 250);
  t.unref?.();
  state.nodeTicks.set(id, t);
});

function broadcast() {
  for (const c of state.clients) {
    try { c.enqueue(TICK); } catch (_) { state.clients.delete(c); }
  }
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
  setInterval(broadcast, 4000).unref();
  // Polled rather than fs.watch: it follows a symlinked theme.css and survives atomic saves.
  fs.watchFile(USER_THEME_FILE, { interval: 1000, persistent: false }, onUserTheme);
  // Pull request approvals: the desktop app opens or closes its PR window on the event, the
  // web reads the session's card again on the tick.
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
  fs.unwatchFile(USER_THEME_FILE);
  clearTimeout(state.debounce);
  for (const c of [...state.clients]) { try { c.close(); } catch (_) {} }
  state.clients.clear();
  state.started = false;
}

function onUserTheme(cur, prev) {
  if (cur.mtimeMs !== prev.mtimeMs || cur.size !== prev.size) broadcastEvent('userTheme', {});
}

// A named event for the open dashboards (e.g. a chart Claude asked to show), next to the ticks.
export function broadcastEvent(name, data) {
  const msg = encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  for (const c of state.clients) {
    try { c.enqueue(msg); } catch (_) { state.clients.delete(c); }
  }
}

// Enregistre un client SSE (le controller d'un ReadableStream). Démarre les watchers
// au premier client. Renvoie une fonction de désinscription (appelée à la fermeture).
export function addClient(controller) {
  ensureStarted();
  state.clients.add(controller);
  return () => state.clients.delete(controller);
}
