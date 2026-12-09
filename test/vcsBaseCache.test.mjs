/*
 * The Worktree scope's cache (vcsBaseDiff in server/vcsDiff.js) must never serve a stale diff.
 * Every step mutates a real git checkout, then checks two things: the fingerprint (ETag) moved,
 * and the cached answer equals a fresh, uncached buildVcsBaseChanges. Also pins the batched
 * old-side reader (one `git cat-file --batch`) against the per-file `git show` it replaced.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);
const GIT_ID = ['-c', 'user.email=t@test', '-c', 'user.name=t', '-c', 'commit.gpgsign=false'];
const git = (cwd, ...args) => execFileP('git', [...GIT_ID, ...args], { cwd });

let vcsBaseDiff, buildVcsBaseChanges, buildVcsChanges, etagMatches;
let T;

beforeAll(async () => {
  const raw = path.join(os.tmpdir(), 'hooked-vcsbase-test-' + process.pid);
  fs.rmSync(raw, { recursive: true, force: true });
  fs.mkdirSync(raw, { recursive: true });
  T = fs.realpathSync(raw); // macOS: /var → /private/var, as git reports it
  ({ vcsBaseDiff, buildVcsBaseChanges, buildVcsChanges, etagMatches } = await import('../server/vcsDiff.js'));
});
afterAll(() => fs.rmSync(T, { recursive: true, force: true }));

// `main` with a.txt and b.txt, then `feature` checked out on top of it with one commit.
async function makeRepo(name) {
  const dir = path.join(T, name);
  fs.mkdirSync(dir, { recursive: true });
  await git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'bee\n');
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-q', '-m', 'init');
  await git(dir, 'checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(dir, 'c.txt'), 'sea\n');
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-q', '-m', 'c');
  return dir;
}

// The cached read, checked against a fresh build: the invariant the cache exists under.
async function read(dir, base = 'main') {
  const r = await vcsBaseDiff(dir, base);
  expect(r.value).toEqual(await buildVcsBaseChanges(dir, base));
  return r;
}
const byName = (r) => Object.fromEntries(r.value.changes.map((c) => [c.name, c]));

describe('vcsBaseDiff — cache hits', () => {
  it('serves the same value and ETag while nothing changed', async () => {
    const dir = await makeRepo('hit');
    const a = await read(dir);
    const b = await vcsBaseDiff(dir, 'main');
    expect(a.etag).toMatch(/^"vb-[0-9a-f]{40}"$/);
    expect(b.etag).toBe(a.etag);
    expect(b.value).toBe(a.value); // the very object: no rebuild
  });

  it('does not fingerprint (nor cache) what is not a git checkout', async () => {
    const dir = path.join(T, 'plain');
    fs.mkdirSync(dir, { recursive: true });
    expect((await vcsBaseDiff(dir, 'main')).etag).toBe(null);
    expect((await vcsBaseDiff(await makeRepo('nobase'), 'no-such-branch')).etag).toBe(null);
  });
});

describe('vcsBaseDiff — invalidation', () => {
  it('a commit', async () => {
    const dir = await makeRepo('commit');
    const a = await read(dir);
    expect(a.value.commits).toBe(1);
    fs.writeFileSync(path.join(dir, 'd.txt'), 'dee\n');
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-q', '-m', 'd');
    const b = await read(dir);
    expect(b.etag).not.toBe(a.etag);
    expect(b.value.commits).toBe(2);
    expect(byName(b)['d.txt'].badge).toBe('added');
  });

  it('an edit of a clean tracked file, then a second same-size edit of the now dirty file', async () => {
    const dir = await makeRepo('edit');
    const a = await read(dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
    const b = await read(dir);
    expect(b.etag).not.toBe(a.etag);
    expect(byName(b)['a.txt'].ops[0]).toMatchObject({ old: 'one\n', new: 'two\n' });
    // `git status` prints the same line for both edits: only the stat signature tells them apart.
    fs.writeFileSync(path.join(dir, 'a.txt'), 'six\n');
    const c = await read(dir);
    expect(c.etag).not.toBe(b.etag);
    expect(byName(c)['a.txt'].ops[0].new).toBe('six\n');
  });

  it('an edit of a file committed on the branch (old side unchanged, disk side moves)', async () => {
    const dir = await makeRepo('edit-committed');
    const a = await read(dir);
    fs.writeFileSync(path.join(dir, 'c.txt'), 'see\n');
    const b = await read(dir);
    expect(b.etag).not.toBe(a.etag);
    expect(byName(b)['c.txt'].ops[0]).toMatchObject({ old: '', new: 'see\n' });
  });

  it('a new untracked file, then its staging (index only)', async () => {
    const dir = await makeRepo('untracked');
    const a = await read(dir);
    fs.writeFileSync(path.join(dir, 'new.txt'), 'fresh\n');
    const b = await read(dir);
    expect(b.etag).not.toBe(a.etag);
    expect(byName(b)['new.txt'].badge).toBe('untracked');
    await git(dir, 'add', 'new.txt');
    const c = await read(dir);
    expect(c.etag).not.toBe(b.etag);
    expect(byName(c)['new.txt'].badge).toBe('added');
  });

  it('a deleted file', async () => {
    const dir = await makeRepo('delete');
    const a = await read(dir);
    fs.rmSync(path.join(dir, 'b.txt'));
    const b = await read(dir);
    expect(b.etag).not.toBe(a.etag);
    expect(byName(b)['b.txt'].badge).toBe('deleted');
  });

  it('a change of base: another base name, then the base ref moving', async () => {
    const dir = await makeRepo('base');
    await git(dir, 'branch', 'other', 'HEAD');
    const a = await read(dir);
    expect(Object.keys(byName(a))).toEqual(['c.txt']);
    const b = await read(dir, 'other');
    expect(b.etag).not.toBe(a.etag);
    expect(b.value.changes).toEqual([]);
    // `main` fast-forwards onto the branch (a fetch, a merge): the merge-base moves with it.
    await git(dir, 'branch', '-f', 'main', 'feature');
    const c = await read(dir);
    expect(c.etag).not.toBe(a.etag);
    expect(c.value.commits).toBe(0);
    expect(c.value.changes).toEqual([]);
  });

  it('a branch rename (HEAD commit unchanged)', async () => {
    const dir = await makeRepo('rename');
    const a = await read(dir);
    await git(dir, 'branch', '-m', 'feature', 'feat/renamed');
    const b = await read(dir);
    expect(b.etag).not.toBe(a.etag);
    expect(b.value.branch).toBe('feat/renamed');
  });

  it('an attached linked worktree is cached apart from its main checkout', async () => {
    const dir = await makeRepo('linked');
    const wt = path.join(T, 'linked-wt');
    await git(dir, 'worktree', 'add', '-q', '-b', 'side', wt, 'main');
    const a = await read(dir);
    const w1 = await read(wt);
    expect(w1.etag).not.toBe(a.etag);
    expect(w1.value.root).toBe(wt);
    fs.writeFileSync(path.join(wt, 'a.txt'), 'linked\n');
    const w2 = await read(wt);
    expect(w2.etag).not.toBe(w1.etag);
    expect(byName(w2)['a.txt'].ops[0].new).toBe('linked\n');
    expect((await read(dir)).etag).toBe(a.etag); // the main checkout did not move
  });
});

describe('batched old-side reads', () => {
  it('reads empty, binary, oversized and oddly named files as `git show` did', async () => {
    const dir = path.join(T, 'odd');
    fs.mkdirSync(dir, { recursive: true });
    await git(dir, 'init', '-q', '-b', 'main');
    const big = 'x'.repeat(250000) + '\n';
    const files = { 'empty.txt': '', 'bin.dat': Buffer.from([1, 0, 2]), 'big.txt': big, 'with space.txt': 's\n', 'new\nline.txt': 'nl\n' };
    for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), c);
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-q', '-m', 'init');
    for (const n of Object.keys(files)) fs.writeFileSync(path.join(dir, n), 'changed\n');
    const r = await buildVcsChanges(dir);
    const got = Object.fromEntries(r.changes.map((c) => [c.name, c]));
    expect(got['empty.txt'].ops[0].old).toBe('');
    expect(got['bin.dat'].binary).toBe(true);
    expect(got['big.txt'].ops[0].old).toBe(big.slice(0, 200000));
    expect(got['with space.txt'].ops[0].old).toBe('s\n');
    expect(got['new\nline.txt'].ops[0].old).toBe('nl\n'); // falls back to `git show`
    for (const c of r.changes) if (!c.binary) expect(c.ops[0].new).toBe('changed\n');
  });
});

describe('etagMatches (If-None-Match)', () => {
  it('compares weakly, as RFC 9110 says: the response compression weakens the ETag', () => {
    const e = '"vb-abc"';
    expect(etagMatches(e, e)).toBe(true);
    expect(etagMatches('W/"vb-abc"', e)).toBe(true);
    expect(etagMatches('"x", W/"vb-abc"', e)).toBe(true);
    expect(etagMatches('*', e)).toBe(true);
    expect(etagMatches('"vb-abd"', e)).toBe(false);
    expect(etagMatches('W/"vb-ab"', e)).toBe(false);
    expect(etagMatches(null, e)).toBe(false);
    expect(etagMatches('', e)).toBe(false);
  });
});
