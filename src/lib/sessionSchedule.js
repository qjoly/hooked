// Scheduled tasks inside a session (pure, shared by server and UI): parsing, next run, the message
// a run sends. Server side in server/sessionSchedules.js.
import { parseCron, nextRun } from './cron.js';

export const MIN_EVERY_SEC = 60;
export const MAX_RUNS = 100;          // backstop budget of a recurring task: it pauses there
export const MAX_PER_SESSION = 10;
export const DONE_MARKER = 'LOOP_COMPLETE';

const UNIT = { s: 1, m: 60, h: 3600, d: 86400 };

// '90s', '10m', '1h30m', '2d' → seconds, or null.
export function parseDuration(s) {
  const m = /^((?:\d+[smhd])+)$/i.exec(String(s || '').trim());
  if (!m) return null;
  let total = 0;
  for (const [, n, u] of m[1].toLowerCase().matchAll(/(\d+)([smhd])/g)) total += Number(n) * UNIT[u];
  return total > 0 ? total : null;
}

export function fmtDuration(sec) {
  const parts = [];
  for (const [u, n] of [['d', 86400], ['h', 3600], ['m', 60], ['s', 1]]) {
    if (sec >= n) { parts.push(Math.floor(sec / n) + u); sec %= n; }
  }
  return parts.join('') || '0s';
}

// '15:00', '9', '2026-12-01 09:00', '2026-12-01T09:00' → epoch ms, the next such time after `now`.
function parseAt(s, now) {
  const full = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})$/.exec(s);
  if (full) {
    const [, y, mo, d, h, mi] = full.map(Number);
    return new Date(y, mo - 1, d, h, mi).getTime();
  }
  const t = /^(\d{1,2})(?::(\d{2}))?$/.exec(s);
  if (!t) return null;
  const h = Number(t[1]);
  const mi = Number(t[2] || 0);
  if (h > 23 || mi > 59) return null;
  const d = new Date(now);
  d.setHours(h, mi, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

// The schedule part of a spec and the text after it: { when, rest } or { error }.
// when = { kind: 'once', at } | { kind: 'every', everySec } | { kind: 'cron', cron }.
export function parseWhen(spec, now = Date.now()) {
  const s = String(spec || '').trim();
  let m;
  if ((m = /^every\s+(\S+)\s*([\s\S]*)$/i.exec(s))) {
    const sec = parseDuration(m[1]);
    if (!sec) return { error: `invalid interval: ${m[1]}` };
    if (sec < MIN_EVERY_SEC) return { error: `the shortest interval is ${MIN_EVERY_SEC}s` };
    return { when: { kind: 'every', everySec: sec }, rest: m[2] };
  }
  if ((m = /^cron\s+((?:\S+\s+){4}\S+)\s*([\s\S]*)$/i.exec(s)) || (m = /^cron\s+(@\w+)\s*([\s\S]*)$/i.exec(s))) {
    try { if (!nextRun(parseCron(m[1]), now)) return { error: 'this cron expression never fires' }; }
    catch (e) { return { error: e.message }; }
    return { when: { kind: 'cron', cron: m[1].trim() }, rest: m[2] };
  }
  if ((m = /^at\s+(\d{4}-\d{2}-\d{2}[T ]\d{1,2}:\d{2}|\d{1,2}(?::\d{2})?)\s*([\s\S]*)$/i.exec(s))) {
    const at = parseAt(m[1].trim(), now);
    if (at == null) return { error: `invalid time: ${m[1]}` };
    if (at <= now) return { error: 'that time is already past' };
    return { when: { kind: 'once', at: new Date(at).toISOString() }, rest: m[2] };
  }
  if ((m = /^(?:in\s+)?(\d+[smhd]\S*)\s*([\s\S]*)$/i.exec(s))) {
    const sec = parseDuration(m[1]);
    if (!sec) return { error: `invalid delay: ${m[1]}` };
    return { when: { kind: 'once', at: new Date(now + sec * 1000).toISOString() }, rest: m[2] };
  }
  return { error: 'expected "in 30m", "at 15:00", "every 10m" or "cron <5 fields>"' };
}

export const USAGE = '/later in 30m <prompt> · /later at 15:00 <prompt> · /later every 10m <prompt> [--times N] · /later cron 0 9 * * 1-5 <prompt>';

// A composer line: null if it is not /later, else { task } | { error } | { list: true }.
export function parseLaterCommand(text, now = Date.now()) {
  const m = /^\/later(?:\s+([\s\S]*))?$/i.exec(String(text || '').trim());
  if (!m) return null;
  let rest = (m[1] || '').trim();
  if (!rest || rest === 'list') return { list: true };
  let times = null;
  const t = /\s+--times\s+(\d+)\s*$/.exec(rest);
  if (t) { times = Number(t[1]); rest = rest.slice(0, t.index); }
  const w = parseWhen(rest, now);
  if (w.error) return { error: `${w.error}. Usage: ${USAGE}` };
  const prompt = w.rest.trim();
  if (!prompt) return { error: `missing prompt. Usage: ${USAGE}` };
  if (times != null && (times < 1 || w.when.kind === 'once')) return { error: '--times only applies to a recurring task, and must be at least 1' };
  return { task: { ...w.when, prompt, times } };
}

// When a task first runs: a recurring one right away (like Hermes' /loop), a one-shot at its time.
export function firstRunAt(task, now = Date.now()) {
  if (task.kind === 'once') return Date.parse(task.at);
  if (task.kind === 'every') return now;
  const d = nextRun(parseCron(task.cron), now);
  return d ? d.getTime() : null;
}

// After a run at `firedAt`: the next one, anchored on the fire, so missed runs collapse into one.
export function nextRunAfter(task, firedAt) {
  if (task.kind === 'every') return firedAt + task.everySec * 1000;
  if (task.kind === 'cron') {
    const d = nextRun(parseCron(task.cron), firedAt);
    return d ? d.getTime() : null;
  }
  return null;
}

export function describeSchedule(task) {
  if (task.kind === 'every') return `every ${fmtDuration(task.everySec)}`;
  if (task.kind === 'cron') return `cron ${task.cron}`;
  return 'at ' + new Date(task.at).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' });
}

// The user message a run sends: an ordinary turn, so the prompt cache stays intact.
export function runMessage(task, run) {
  const recurring = task.kind !== 'once';
  const count = recurring ? ` · run ${run}${task.times ? '/' + task.times : ''}` : '';
  const lines = [`[Scheduled task · ${describeSchedule(task)}${count}]`, task.prompt];
  if (recurring) {
    lines.push('', `(Recurring task set in this session. Check the current state fresh. If nothing meaningful changed, say so in one line and stop: do not invent work. When the task is finished or no longer makes sense, end your reply with ${DONE_MARKER} on its own line.)`);
  }
  return lines.join('\n');
}

export function saysDone(text) {
  return new RegExp(`^\\s*${DONE_MARKER}\\s*$`, 'm').test(String(text || ''));
}
