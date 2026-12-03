// Scheduled tasks of every session (GET /api/session-schedules), shared by the sidebar, the dock
// card and the Scheduled page. One poll for the whole tab, started by whoever shows them first.
import { jget, jpost } from './api.js';

export const sched = $state({ tasks: [], loaded: false });

let timer = null;
let users = 0;
// Sessions whose pane is open (id → count). On a multi-machine hub GET /api/session-schedules lists
// only this hub's tasks: a session of another machine keeps its tasks over there, and a request that
// names the session (`?session=`) is routed to its machine (server/remoteRoute.js).
const watched = new Map();

export async function refreshSchedules() {
  let tasks = [];
  try { tasks = (await jget('/api/session-schedules')).tasks || []; }
  catch (_) { tasks = []; }
  const missing = [...watched.keys()].filter((id) => !tasks.some((t) => t.session === id));
  const extra = await Promise.all(missing.map((id) =>
    jget('/api/session-schedules?session=' + encodeURIComponent(id)).then((d) => d.tasks || []).catch(() => [])));
  const seen = new Set(tasks.map((t) => t.id));
  sched.tasks = [...tasks, ...extra.flat().filter((t) => !seen.has(t.id))];
  sched.loaded = true;
}

// Call from an $effect while the flag is on; returns the cleanup. `sessionId`: an open session pane,
// whose tasks are fetched from its own machine when the hub does not list them.
export function watchSchedules(sessionId = null) {
  users++;
  if (sessionId) watched.set(sessionId, (watched.get(sessionId) || 0) + 1);
  if (!timer) timer = setInterval(refreshSchedules, 20000);
  refreshSchedules();
  return () => {
    if (sessionId) { const n = (watched.get(sessionId) || 1) - 1; if (n) watched.set(sessionId, n); else watched.delete(sessionId); }
    if (--users === 0) { clearInterval(timer); timer = null; }
  };
}

export const tasksOf = (sessionId) => sched.tasks.filter((t) => t.session === sessionId);

export async function scheduleOp(body) {
  const r = await jpost('/api/session-schedules', body);
  await refreshSchedules();
  return r;
}

// "in 4m", "running", the pause reason… for a task at `now`.
export function scheduleStatus(t, now, fmtSpan) {
  if (t.inFlight) return 'running';
  if (t.paused) return t.pauseReason || 'paused';
  if (t.nextAt == null) return '';
  const ms = t.nextAt - now;
  return ms <= 0 ? 'due, waits for idle' : 'in ' + (ms < 60000 ? Math.ceil(ms / 1000) + 's' : fmtSpan(ms));
}

export const scheduleIcon = (t) => (t.kind === 'once' ? 'clock' : 'rotate-cw');
