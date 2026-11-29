// Scheduled tasks of every session (GET /api/session-schedules), shared by the sidebar, the dock
// card and the Scheduled page. One poll for the whole tab, started by whoever shows them first.
import { jget, jpost } from './api.js';

export const sched = $state({ tasks: [], loaded: false });

let timer = null;
let users = 0;

export async function refreshSchedules() {
  try { sched.tasks = (await jget('/api/session-schedules')).tasks; }
  catch (_) { sched.tasks = []; }
  sched.loaded = true;
}

// Call from an $effect while the flag is on; returns the cleanup.
export function watchSchedules() {
  users++;
  if (!timer) { refreshSchedules(); timer = setInterval(refreshSchedules, 20000); }
  return () => { if (--users === 0) { clearInterval(timer); timer = null; } };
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
