/*
 * Scheduled tasks inside a session (feature flag `sessionSchedules`): a prompt sent into an
 * existing session once at a time, every N, or on a cron schedule, as an ordinary user turn. Unlike
 * the Cron module, which starts a new session per run, the task keeps the conversation's context.
 *
 * A run only goes out while the session is idle; runs missed meanwhile collapse into one. A session
 * that is no longer live is resumed. A recurring task ends on LOOP_COMPLETE in the reply, on
 * --times, or pauses at MAX_RUNS; interrupting a run pauses it (after Hermes' /loop).
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HOOKED_DIR } from './config.js';
import { readSettings } from './settings.js';
import { readSessionMeta } from './sessionMeta.js';
import { registerAgentExtension } from './agentExtensions.js';
import { agentSession, deliverReply, launchSession, sessionIdForLaunchKey } from './agent.js';
import {
  parseWhen, parseLaterCommand, firstRunAt, nextRunAfter, runMessage, saysDone, describeSchedule,
  MAX_RUNS, MAX_PER_SESSION,
} from '../src/lib/sessionSchedule.js';

const FILE = () => path.join(process.env.HOOKED_DATA_DIR || HOOKED_DIR, 'session-schedules.json');
const TICK_MS = 5000;
const REG = (globalThis[Symbol.for('hooked.sessionSchedules')] ??= { timer: null, firing: new Set() });

export const schedulesOn = (settings = readSettings()) => settings.featureFlags?.sessionSchedules === true;

const bad = (msg) => Object.assign(new Error(msg), { code: 400 });

function load() {
  try {
    const d = JSON.parse(fs.readFileSync(FILE(), 'utf8'));
    return Array.isArray(d.tasks) ? d.tasks : [];
  } catch (_) { return []; }
}
function save(tasks) {
  fs.mkdirSync(path.dirname(FILE()), { recursive: true });
  const tmp = FILE() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ tasks }, null, 2) + '\n');
  fs.renameSync(tmp, FILE());
}
function mutate(fn) {
  const tasks = load();
  const out = fn(tasks);
  save(tasks);
  return out;
}

const view = (t) => ({ ...t, label: describeSchedule(t) });

export function listSchedules({ session } = {}) {
  return load().filter((t) => !session || t.session === session).map(view);
}

// when: a spec string ("in 30m", "every 10m"…) or an already parsed { kind, … }.
export function addSchedule({ session, when, prompt, times = null, createdBy = 'user' }, now = Date.now()) {
  if (typeof session !== 'string' || !/^[A-Za-z0-9._-]+$/.test(session)) throw bad('invalid session id');
  const text = typeof prompt === 'string' ? prompt.trim() : '';
  if (!text) throw bad('prompt required');
  let w = when;
  if (typeof when === 'string') {
    const r = parseWhen(when, now);
    if (r.error) throw bad(r.error);
    if (r.rest.trim()) throw bad(`unexpected text after the schedule: ${r.rest.trim()}`);
    w = r.when;
  }
  if (!w || !['once', 'every', 'cron'].includes(w.kind)) throw bad('invalid schedule');
  const n = times == null || times === '' ? null : Number(times);
  if (n != null && (!Number.isInteger(n) || n < 1 || w.kind === 'once')) throw bad('times only applies to a recurring task, and must be at least 1');
  const task = {
    id: crypto.randomBytes(5).toString('hex'),
    session,
    kind: w.kind,
    ...(w.kind === 'once' ? { at: w.at } : w.kind === 'every' ? { everySec: w.everySec } : { cron: w.cron }),
    prompt: text,
    times: n,
    runs: 0,
    paused: false,
    pauseReason: null,
    nextAt: firstRunAt(w, now),
    lastRunAt: null,
    inFlight: false,
    createdBy,
    createdAt: new Date(now).toISOString(),
  };
  if (task.nextAt == null) throw bad('this schedule never fires');
  return mutate((tasks) => {
    if (tasks.filter((t) => t.session === session).length >= MAX_PER_SESSION) throw bad(`at most ${MAX_PER_SESSION} tasks per session`);
    tasks.push(task);
    return view(task);
  });
}

// op: pause | resume | cancel | run (run now, without changing the schedule).
export function updateSchedule(id, op, now = Date.now()) {
  return mutate((tasks) => {
    const i = tasks.findIndex((t) => t.id === id);
    if (i < 0) throw bad('no such task');
    const t = tasks[i];
    if (op === 'cancel') { tasks.splice(i, 1); return null; }
    if (op === 'pause') Object.assign(t, { paused: true, pauseReason: 'paused' });
    else if (op === 'resume') {
      // Re-anchored: a resumed task does not fire a stale run at once, except a one-shot whose time passed.
      const next = t.kind === 'once' ? Math.max(now, Date.parse(t.at) || now) : t.kind === 'every' ? now + t.everySec * 1000 : nextRunAfter(t, now);
      Object.assign(t, { paused: false, pauseReason: null, nextAt: next, runs: t.runs >= MAX_RUNS ? 0 : t.runs });
    } else if (op === 'run') Object.assign(t, { paused: false, pauseReason: null, nextAt: now });
    else throw bad('unknown op');
    return view(t);
  });
}

function pause(id, reason) {
  mutate((tasks) => {
    const t = tasks.find((x) => x.id === id);
    if (t) Object.assign(t, { paused: true, pauseReason: reason, inFlight: false });
  });
}

function fire(t, now) {
  const run = t.runs + 1;
  const text = runMessage(t, run);
  mutate((tasks) => {
    const x = tasks.find((y) => y.id === t.id);
    if (!x) return;
    Object.assign(x, { inFlight: true, runs: run, lastRunAt: new Date(now).toISOString(), nextAt: nextRunAfter(x, now) });
  });
  REG.firing.add(t.session);
  const done = (err) => {
    REG.firing.delete(t.session);
    if (err) pause(t.id, 'could not run: ' + (err.message || err));
  };
  if (agentSession(t.session)) deliverReply(t.session, text, (err) => done(err));
  else launchSession({ resumeId: t.session, prompt: text }, (err) => done(err));
}

// One pass: fire what is due on an idle session.
export function tickSessionSchedules(now = Date.now()) {
  if (!schedulesOn()) return;
  const tasks = load();
  const meta = readSessionMeta();
  const busySessions = new Set(tasks.filter((t) => t.inFlight).map((t) => t.session));
  for (const t of tasks) {
    if (t.inFlight) {
      // The run's turn never ended here (the session died): drop the flag after a while.
      if (!agentSession(t.session) && now - Date.parse(t.lastRunAt || 0) > 5 * 60_000) settle(t.id, null);
      continue;
    }
    if (t.paused || t.nextAt == null || t.nextAt > now) continue;
    if (busySessions.has(t.session) || REG.firing.has(t.session)) continue;
    if (meta[t.session]?.archived) { pause(t.id, 'session archived'); continue; }
    const st = agentSession(t.session);
    if (st && (st.busy || st.pendingAsk || !st.sawMsg)) continue;
    busySessions.add(t.session);
    fire(t, now);
  }
}

// End of the turn a run started: one-shots and finished recurring tasks go, the budget pauses.
function settle(id, text) {
  mutate((tasks) => {
    const i = tasks.findIndex((t) => t.id === id);
    if (i < 0) return;
    const t = tasks[i];
    t.inFlight = false;
    if (t.kind === 'once' || saysDone(text) || (t.times && t.runs >= t.times) || t.nextAt == null) tasks.splice(i, 1);
    else if (t.runs >= MAX_RUNS) Object.assign(t, { paused: true, pauseReason: `stopped after ${MAX_RUNS} runs` });
  });
}

function onTurnEnd({ id, text }) {
  for (const t of load()) if (t.session === id && t.inFlight) settle(t.id, text);
}

function onInterrupt(id) {
  for (const t of load()) if (t.session === id && t.inFlight) pause(t.id, 'interrupted');
}

// `/later …` typed in a session's composer.
function onCommand(id, text) {
  const r = parseLaterCommand(text);
  if (!r) return null;
  if (r.error) throw bad(r.error);
  if (r.list) return { tasks: listSchedules({ session: id }) };
  const { prompt, times, ...when } = r.task;
  return { task: addSchedule({ session: id, when, prompt, times }) };
}

export function sessionForLaunchKey(key) {
  return typeof key === 'string' && key ? sessionIdForLaunchKey(key) : null;
}

export function startSessionSchedules({ service = false } = {}) {
  registerAgentExtension('sessionSchedules', {
    onTurnEnd: (info) => { if (schedulesOn()) onTurnEnd(info); },
    onInterrupt: (id) => { if (schedulesOn()) onInterrupt(id); },
    onCommand: (id, text) => (schedulesOn() ? onCommand(id, text) : null),
  });
  // Runs resume sessions, so only the service fires them (same rule as the Cron module).
  if (!service || REG.timer) return;
  REG.timer = setInterval(() => { try { tickSessionSchedules(); } catch (e) { console.error('[hooked] session schedules: ' + (e.message || e)); } }, TICK_MS);
  REG.timer.unref?.();
}
