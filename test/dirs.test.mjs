/*
 * Folder browser (server/dirs.js): lists subfolders only, hides dot folders unless asked, flags git
 * repositories, and falls back to the nearest existing parent.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listDirs, resolveStart } from '../server/dirs.js';

const TMP = fs.realpathSync(os.tmpdir()) + '/hooked-dirs-test-' + process.pid;

beforeAll(() => {
  for (const d of ['b', 'A', '.hidden', 'repo/.git', 'repo/src']) fs.mkdirSync(path.join(TMP, d), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'file.txt'), 'x');
  fs.symlinkSync(path.join(TMP, 'b'), path.join(TMP, 'link-to-b'));
  fs.symlinkSync(path.join(TMP, 'file.txt'), path.join(TMP, 'link-to-file'));
});
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

describe('listDirs', () => {
  it('lists folders and folder symlinks, sorted, without files or dot folders', () => {
    const r = listDirs(TMP);
    expect(r.dir).toBe(TMP);
    expect(r.parent).toBe(path.dirname(TMP));
    expect(r.entries.map((e) => e.name)).toEqual(['A', 'b', 'link-to-b', 'repo']);
    expect(r.entries.find((e) => e.name === 'repo').git).toBe(true);
    expect(r.entries.find((e) => e.name === 'b').git).toBe(false);
  });

  it('keeps dot folders with hidden', () => {
    expect(listDirs(TMP, { hidden: true }).entries.map((e) => e.name)).toContain('.hidden');
  });

  it('flags the listed folder itself as a git repository', () => {
    expect(listDirs(path.join(TMP, 'repo')).git).toBe(true);
  });

  it('has no parent at the root', () => {
    expect(listDirs('/').parent).toBe(null);
  });
});

describe('resolveStart', () => {
  it('falls back to the nearest existing parent', () => {
    expect(resolveStart(path.join(TMP, 'repo/missing/deeper'))).toBe(path.join(TMP, 'repo'));
  });
  it('resolves empty, ~ and relative paths against home', () => {
    expect(resolveStart('', TMP)).toBe(TMP);
    expect(resolveStart('~/repo', TMP)).toBe(path.join(TMP, 'repo'));
    expect(resolveStart('repo/src', TMP)).toBe(path.join(TMP, 'repo/src'));
  });
  it('treats a file as its folder', () => {
    expect(resolveStart(path.join(TMP, 'file.txt'))).toBe(TMP);
  });
});
