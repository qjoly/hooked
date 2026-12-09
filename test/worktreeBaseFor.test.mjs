/*
 * worktreeBaseFor (server/worktrees.js) caches its git answers behind file fingerprints. Every test
 * warms the cache first, then changes what git would read, and expects the new answer at once.
 * Throwaway repositories, fake remote-tracking refs: no network.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const TMP = fs.realpathSync(os.tmpdir()) + '/hooked-wtbase-test-' + process.pid;
const DATA = path.join(TMP, 'data');
const REGISTRY = path.join(DATA, 'worktrees.json');
process.env.HOOKED_DATA_DIR = DATA;
process.env.HOOKED_PROJECTS_DIR = path.join(TMP, 'projects');
Object.assign(process.env, {
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
});

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// A repository with origin/main and origin/dev, origin/HEAD on origin/main.
function makeRepo(name) {
  const repo = path.join(TMP, name);
  fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'sub', 'a.txt'), 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(repo, 'update-ref', 'refs/remotes/origin/dev', 'HEAD');
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  return repo;
}

// Runs fn with git off the PATH: an answer that still comes back was served from the cache.
async function withoutGit(fn) {
  const saved = process.env.PATH;
  process.env.PATH = path.join(TMP, 'no-bin');
  try { return await fn(); } finally { process.env.PATH = saved; }
}

let wt;
let n = 0;
let repo;
beforeAll(async () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });
  wt = await import('../server/worktrees.js');
});
beforeEach(() => {
  repo = makeRepo('repo' + ++n);
  fs.rmSync(REGISTRY, { force: true });
});

describe('worktreeBaseFor cache', () => {
  it('answers a warm call without spawning git', async () => {
    const sub = path.join(repo, 'sub');
    expect(await wt.worktreeBaseFor(sub)).toBe('origin/main');
    expect(await withoutGit(() => wt.worktreeBaseFor(sub))).toBe('origin/main');
  });

  it('follows origin/HEAD when it moves', async () => {
    expect(await wt.worktreeBaseFor(repo)).toBe('origin/main');
    git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/dev');
    expect(await wt.worktreeBaseFor(repo)).toBe('origin/dev');
  });

  it('falls back to the current branch, and follows a checkout, once origin/HEAD is gone', async () => {
    expect(await wt.worktreeBaseFor(repo)).toBe('origin/main');
    git(repo, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
    expect(await wt.worktreeBaseFor(repo)).toBe('main');
    git(repo, 'checkout', '-q', '-b', 'topic');
    expect(await wt.worktreeBaseFor(repo)).toBe('topic');
  });

  it('follows a hand edit of the registry base, even at the same size', async () => {
    expect(await wt.worktreeBaseFor(repo)).toBe('origin/main');
    fs.writeFileSync(REGISTRY, JSON.stringify({ [repo]: { base: 'origin/aaa' } }));
    expect(await wt.worktreeBaseFor(repo)).toBe('origin/aaa');
    fs.writeFileSync(REGISTRY, JSON.stringify({ [repo]: { base: 'origin/bbb' } }));
    expect(await wt.worktreeBaseFor(repo)).toBe('origin/bbb');
    fs.rmSync(REGISTRY);
    expect(await wt.worktreeBaseFor(repo)).toBe('origin/main');
  });

  it('reads the base recorded by createWorktree for the new worktree', async () => {
    fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify({ worktrees: { location: path.join(TMP, 'wt' + n) } }));
    expect(await wt.worktreeBaseFor(repo)).toBe('origin/main');
    const created = await wt.createWorktree({ cwd: repo, base: 'main', branch: 'feat/x' + n });
    expect(await wt.worktreeBaseFor(created.path)).toBe('main');
    expect(await wt.worktreeBaseFor(repo)).toBe('origin/main');
  });

  it('returns null once cwd stops being a repository', async () => {
    const sub = path.join(repo, 'sub');
    expect(await wt.worktreeBaseFor(sub)).toBe('origin/main');
    fs.rmSync(path.join(repo, '.git'), { recursive: true, force: true });
    expect(await wt.worktreeBaseFor(sub)).toBeNull();
  });

  it('returns null once a linked worktree is removed or pruned', async () => {
    const linked = path.join(TMP, 'linked' + n);
    git(repo, 'worktree', 'add', '-q', '-b', 'side' + n, linked);
    expect(await wt.worktreeBaseFor(linked)).toBe('origin/main');
    // The admin dir goes away while the checkout stays: git no longer sees a repository there.
    fs.rmSync(path.join(repo, '.git', 'worktrees', path.basename(linked)), { recursive: true });
    expect(await wt.worktreeBaseFor(linked)).toBeNull();
    fs.rmSync(linked, { recursive: true });
    expect(await wt.worktreeBaseFor(linked)).toBeNull();
  });

  it('picks up a repository created between cwd and the cached toplevel', async () => {
    const sub = path.join(repo, 'sub');
    expect(await wt.worktreeBaseFor(sub)).toBe('origin/main');
    git(sub, 'init', '-q', '-b', 'inner');
    git(sub, 'commit', '-q', '--allow-empty', '-m', 'inner');
    expect(await wt.worktreeBaseFor(sub)).toBe('inner');
  });

  it('caches a non-repository, and sees it become one', async () => {
    const plain = path.join(TMP, 'plain' + n);
    fs.mkdirSync(plain);
    expect(await wt.worktreeBaseFor(plain)).toBeNull();
    expect(await withoutGit(() => wt.worktreeBaseFor(plain))).toBeNull();
    git(plain, 'init', '-q', '-b', 'fresh');
    expect(await wt.worktreeBaseFor(plain)).toBe('fresh');
  });
});
