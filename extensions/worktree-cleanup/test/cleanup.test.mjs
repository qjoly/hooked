/*
 * Automatic cleanup of hooked's worktrees (extensions/worktree-cleanup): the plan, then a real run
 * against a throwaway repository (no remote, no network, no gh).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const TMP = fs.realpathSync(os.tmpdir()) + '/hooked-wt-cleanup-test-' + process.pid;
const REPO = path.join(TMP, 'repo');
const LOCATION = path.join(TMP, 'wt');
process.env.HOOKED_DATA_DIR = path.join(TMP, 'data');
Object.assign(process.env, {
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
});

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

let wt;
let ctx;
beforeAll(async () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(REPO, { recursive: true });
  fs.mkdirSync(process.env.HOOKED_DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.HOOKED_DATA_DIR, 'settings.json'), JSON.stringify({ worktrees: { location: LOCATION } }));
  git(REPO, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(REPO, 'a.txt'), 'a\n');
  git(REPO, 'add', '.');
  git(REPO, 'commit', '-qm', 'init');
  wt = await import('../../../server/worktrees.js');
  const { buildContext } = await import('../../../server/ext/context.js');
  ctx = buildContext({ id: 'worktree-cleanup', service: false, settings: () => ({}) });
});

describe('worktree cleanup', () => {
  const DAY = 86_400_000;
  const NOW = Date.parse('2026-11-13T12:00:00Z');
  const rules = { onArchive: true, inactiveDays: 0 };
  const plan = (o) => cleanup.planWorktreeCleanup({ registry: {}, sessions: [], meta: {}, liveCwds: [], rules, now: NOW, ...o });
  let cleanup;
  beforeAll(async () => { cleanup = await import('../server/cleanup.js'); cleanup.useCleanupContext(ctx); });

  it('picks a worktree once every session in it is archived', () => {
    const registry = { '/w/a': { branch: 'feat/a', createdAt: '2026-11-10T00:00:00Z', sessions: ['s1', 's2'] } };
    const sessions = [{ id: 's1', project: '/w/a' }, { id: 's2', project: '/w/a/sub' }, { id: 's3', project: '/w/ab' }];
    expect(plan({ registry, sessions, meta: { s1: { archived: true } } })).toEqual([]);
    expect(plan({ registry, sessions, meta: { s1: { archived: true }, s2: { archived: true } } }))
      .toEqual([{ path: '/w/a', branch: 'feat/a', reason: 'archived', live: false }]);
  });

  it('picks a worktree whose sessions are all gone, after a grace period', () => {
    const registry = { '/w/a': { createdAt: new Date(NOW - 10 * 60_000).toISOString(), sessions: ['s1'] } };
    expect(plan({ registry })).toEqual([]);
    registry['/w/a'].createdAt = new Date(NOW - 2 * 3_600_000).toISOString();
    expect(plan({ registry })).toMatchObject([{ reason: 'sessions deleted' }]);
    expect(plan({ registry: { '/w/b': { createdAt: '2020-01-01T00:00:00Z', sessions: [] } } })).toEqual([]);
  });

  it('picks an idle worktree by its last session activity', () => {
    const registry = { '/w/a': { createdAt: new Date(NOW - 30 * DAY).toISOString() } };
    const idle = { onArchive: false, inactiveDays: 7 };
    expect(plan({ registry, rules: idle, sessions: [{ id: 's', project: '/w/a', lastTs: new Date(NOW - 2 * DAY).toISOString() }] })).toEqual([]);
    expect(plan({ registry, rules: idle, sessions: [{ id: 's', project: '/w/a', lastTs: new Date(NOW - 8 * DAY).toISOString() }] }))
      .toMatchObject([{ reason: 'inactive for 7 days' }]);
  });

  it('flags live worktrees, skips removed ones, and does nothing with every rule off', () => {
    const registry = { '/w/a': { createdAt: '2020-01-01T00:00:00Z' }, '/w/b': { removedAt: '2026-11-01T00:00:00Z' } };
    const idle = { onArchive: false, inactiveDays: 1 };
    expect(plan({ registry, rules: idle, liveCwds: ['/w/a/x'] })).toMatchObject([{ path: '/w/a', live: true }]);
    expect(plan({ registry, rules: { onArchive: false, inactiveDays: 0 } })).toEqual([]);
  });

  it('removes archived worktrees, keeps dirty and live ones', async () => {
    const clean = await wt.createWorktree({ cwd: REPO, base: 'main', branch: 'feat/archived' });
    const dirty = await wt.createWorktree({ cwd: REPO, base: 'main', branch: 'feat/dirty' });
    const busy = await wt.createWorktree({ cwd: REPO, base: 'main', branch: 'feat/busy' });
    fs.writeFileSync(path.join(dirty.path, 'wip.txt'), 'wip\n');
    const sessions = [{ id: 'a', project: clean.path }, { id: 'd', project: dirty.path }, { id: 'b', project: busy.path }];
    const meta = { a: { archived: true }, d: { archived: true }, b: { archived: true } };

    const report = await cleanup.runWorktreeCleanup({ rules, sessions, meta, liveCwds: [busy.path] });
    expect(report.removed).toMatchObject([{ path: clean.path, reason: 'archived' }]);
    expect(report.kept.map((k) => k.path).sort()).toEqual([busy.path, dirty.path].sort());
    expect(report.failed).toEqual([]);
    expect(fs.existsSync(clean.path)).toBe(false);
    expect(fs.existsSync(dirty.path)).toBe(true);
    expect(wt.readWorktreeRegistry()[clean.path].removedAt).toEqual(expect.any(String));

    for (const p of [dirty.path, busy.path]) await wt.removeWorktree(p, { force: true, forget: true });
  });
});
