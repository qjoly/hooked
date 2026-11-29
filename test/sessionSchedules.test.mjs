import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseDuration, parseWhen, parseLaterCommand, firstRunAt, nextRunAfter, runMessage, saysDone, MAX_RUNS,
} from '../src/lib/sessionSchedule.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-schedules-'));
process.env.HOOKED_DATA_DIR = TMP;
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

// Noon, local time: "at 15:00" is later today, "at 9" tomorrow.
const NOW = new Date(2026, 10, 29, 12, 0, 0).getTime();

describe('parsing', () => {
  it('reads durations', () => {
    expect(parseDuration('90s')).toBe(90);
    expect(parseDuration('1h30m')).toBe(5400);
    expect(parseDuration('2d')).toBe(172800);
    expect(parseDuration('10')).toBeNull();
  });

  it('reads one-shot, interval and cron schedules', () => {
    expect(parseWhen('in 30m check CI', NOW)).toEqual({ when: { kind: 'once', at: new Date(NOW + 1800e3).toISOString() }, rest: 'check CI' });
    expect(parseWhen('30m check', NOW).when.kind).toBe('once');
    expect(Date.parse(parseWhen('at 15:00 x', NOW).when.at)).toBe(new Date(2026, 10, 29, 15, 0).getTime());
    expect(Date.parse(parseWhen('at 9 x', NOW).when.at)).toBe(new Date(2026, 10, 30, 9, 0).getTime());
    expect(Date.parse(parseWhen('at 2026-12-01 09:30 x', NOW).when.at)).toBe(new Date(2026, 11, 1, 9, 30).getTime());
    expect(parseWhen('every 10m poll', NOW)).toEqual({ when: { kind: 'every', everySec: 600 }, rest: 'poll' });
    expect(parseWhen('cron 0 9 * * 1-5 standup', NOW)).toEqual({ when: { kind: 'cron', cron: '0 9 * * 1-5' }, rest: 'standup' });
  });

  it('refuses what it cannot schedule', () => {
    expect(parseWhen('every 10s x', NOW).error).toMatch('shortest interval');
    expect(parseWhen('at 2020-01-01 09:00 x', NOW).error).toMatch('past');
    expect(parseWhen('cron 0 0 30 2 * x', NOW).error).toMatch('never fires');
    expect(parseWhen('tomorrow x', NOW).error).toMatch('expected');
  });

  it('reads the /later command', () => {
    expect(parseLaterCommand('hello')).toBeNull();
    expect(parseLaterCommand('/later')).toEqual({ list: true });
    expect(parseLaterCommand('/later every 5m poll the deploy --times 3', NOW)).toEqual({ task: { kind: 'every', everySec: 300, prompt: 'poll the deploy', times: 3 } });
    expect(parseLaterCommand('/later in 5m', NOW).error).toMatch('missing prompt');
    expect(parseLaterCommand('/later in 5m x --times 2', NOW).error).toMatch('recurring');
  });

  it('runs recurring tasks at once, then anchored on each run', () => {
    expect(firstRunAt({ kind: 'every', everySec: 600 }, NOW)).toBe(NOW);
    expect(nextRunAfter({ kind: 'every', everySec: 600 }, NOW)).toBe(NOW + 600e3);
    expect(nextRunAfter({ kind: 'cron', cron: '0 9 * * *' }, NOW)).toBe(new Date(2026, 10, 30, 9, 0).getTime());
    expect(nextRunAfter({ kind: 'once', at: 'x' }, NOW)).toBeNull();
  });

  it('tells a recurring run how to stop, and spots the marker', () => {
    expect(runMessage({ kind: 'every', everySec: 600, prompt: 'poll', times: 3 }, 2)).toMatch(/^\[Scheduled task · every 10m · run 2\/3\]\npoll\n[\s\S]*LOOP_COMPLETE/);
    expect(runMessage({ kind: 'once', at: new Date(NOW).toISOString(), prompt: 'go' }, 1)).not.toMatch('LOOP_COMPLETE');
    expect(saysDone('Deploy is live.\nLOOP_COMPLETE\n')).toBe(true);
    expect(saysDone('I will print LOOP_COMPLETE when done')).toBe(false);
  });
});

const live = new Map();
const sent = [];
const resumed = [];
let ext = null;
vi.mock('../server/agent.js', () => ({
  agentSession: (id) => live.get(id) || null,
  deliverReply: (id, text, cb) => { sent.push({ id, text }); cb(null); },
  launchSession: (opts, cb) => { resumed.push(opts); cb(null); },
  sessionIdForLaunchKey: (k) => (k === 'key-a' ? 'sess-a' : null),
}));
vi.mock('../server/agentExtensions.js', () => ({ registerAgentExtension: (_id, e) => { ext = e; } }));
vi.mock('../server/settings.js', () => ({ readSettings: () => ({ featureFlags: { sessionSchedules: true } }) }));
vi.mock('../server/sessionMeta.js', () => ({ readSessionMeta: () => ({ 'sess-archived': { archived: true } }) }));

const S = await import('../server/sessionSchedules.js');
S.startSessionSchedules({ service: false });

describe('scheduler', () => {
  beforeEach(() => {
    fs.rmSync(path.join(TMP, 'session-schedules.json'), { force: true });
    live.clear(); sent.length = 0; resumed.length = 0;
  });

  it('fires only on an idle session, once, and anchors the next run', () => {
    live.set('sess-a', { busy: true, sawMsg: true });
    const t = S.addSchedule({ session: 'sess-a', when: 'every 10m', prompt: 'poll' }, NOW);
    S.tickSessionSchedules(NOW);
    expect(sent).toHaveLength(0);
    live.get('sess-a').busy = false;
    S.tickSessionSchedules(NOW + 1000);
    S.tickSessionSchedules(NOW + 2000);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toMatch('run 1');
    ext.onTurnEnd({ id: 'sess-a', text: 'Still running.' });
    expect(S.listSchedules()[0]).toMatchObject({ id: t.id, runs: 1, inFlight: false, nextAt: NOW + 1000 + 600e3 });
  });

  it('ends on the marker or --times, and drops a one-shot after its run', () => {
    live.set('sess-a', { sawMsg: true });
    S.addSchedule({ session: 'sess-a', when: 'every 10m', prompt: 'a' }, NOW);
    S.tickSessionSchedules(NOW);
    ext.onTurnEnd({ id: 'sess-a', text: 'Done.\nLOOP_COMPLETE' });
    expect(S.listSchedules()).toEqual([]);
    S.addSchedule({ session: 'sess-a', when: 'every 10m', prompt: 'b', times: 1 }, NOW);
    S.tickSessionSchedules(NOW);
    ext.onTurnEnd({ id: 'sess-a', text: 'ok' });
    expect(S.listSchedules()).toEqual([]);
    S.addSchedule({ session: 'sess-a', when: 'in 1m', prompt: 'c' }, NOW);
    S.tickSessionSchedules(NOW + 30e3);
    expect(sent).toHaveLength(2);
    S.tickSessionSchedules(NOW + 61e3);
    ext.onTurnEnd({ id: 'sess-a', text: 'ok' });
    expect(S.listSchedules()).toEqual([]);
  });

  it('resumes a session that is not live, and skips an archived one', () => {
    S.addSchedule({ session: 'sess-b', when: 'every 10m', prompt: 'x' }, NOW);
    S.addSchedule({ session: 'sess-archived', when: 'every 10m', prompt: 'y' }, NOW);
    S.tickSessionSchedules(NOW);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({ resumeId: 'sess-b' });
    expect(S.listSchedules({ session: 'sess-archived' })[0]).toMatchObject({ paused: true, pauseReason: 'session archived' });
  });

  it('pauses on interrupt and at the run budget, and resumes', () => {
    live.set('sess-a', { sawMsg: true });
    const t = S.addSchedule({ session: 'sess-a', when: 'every 10m', prompt: 'x' }, NOW);
    S.tickSessionSchedules(NOW);
    ext.onInterrupt('sess-a');
    expect(S.listSchedules()[0]).toMatchObject({ paused: true, pauseReason: 'interrupted', inFlight: false });
    S.updateSchedule(t.id, 'resume', NOW);
    const file = path.join(TMP, 'session-schedules.json');
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    d.tasks[0].runs = MAX_RUNS - 1;
    d.tasks[0].nextAt = NOW;
    fs.writeFileSync(file, JSON.stringify(d));
    S.tickSessionSchedules(NOW);
    ext.onTurnEnd({ id: 'sess-a', text: 'x' });
    expect(S.listSchedules()[0]).toMatchObject({ paused: true, pauseReason: `stopped after ${MAX_RUNS} runs` });
  });

  it('handles /later typed in the composer', () => {
    expect(ext.onCommand('sess-a', 'hello')).toBeNull();
    expect(ext.onCommand('sess-a', '/later every 15m check').task).toMatchObject({ session: 'sess-a', kind: 'every', label: 'every 15m' });
    expect(() => ext.onCommand('sess-a', '/later soon check')).toThrow('expected');
    expect(ext.onCommand('sess-a', '/later').tasks).toHaveLength(1);
  });
});
