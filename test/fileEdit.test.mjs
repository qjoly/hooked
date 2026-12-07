/*
 * Hand edits from the Review lens (server/fileEdit.js) — a real `git init` fixture in a
 * throwaway tmpdir, like test/vcsBlame.test.mjs. Covers the write itself and the refusals the
 * lens relies on: a file outside the session's repositories, lines changed under the reviewer,
 * and a binary file.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

let editFileLines;
let T, repo;

beforeAll(async () => {
  const raw = path.join(os.tmpdir(), 'hooked-fileedit-test-' + process.pid);
  fs.rmSync(raw, { recursive: true, force: true });
  fs.mkdirSync(raw, { recursive: true });
  T = fs.realpathSync(raw);
  repo = path.join(T, 'repo');
  fs.mkdirSync(repo);
  await execFileP('git', ['init', '-q'], { cwd: repo });
  ({ editFileLines } = await import('../server/fileEdit.js'));
});
afterAll(() => { fs.rmSync(T, { recursive: true, force: true }); });

const write = (name, content) => { const p = path.join(repo, name); fs.writeFileSync(p, content); return p; };

describe('editFileLines', () => {
  it('writes the new lines to disk and keeps the file mode', async () => {
    const file = write('a.sh', '#!/bin/sh\necho one\necho two\n');
    fs.chmodSync(file, 0o755);
    const r = await editFileLines(repo, { file, start: 2, end: 2, expected: 'echo one', text: 'echo 1' });
    expect(r).toEqual({ ok: true, start: 2, moved: false });
    expect(fs.readFileSync(file, 'utf8')).toBe('#!/bin/sh\necho 1\necho two\n');
    expect(fs.statSync(file).mode & 0o777).toBe(0o755);
  });

  it('answers a conflict, and leaves the file alone, when the lines changed under the reviewer', async () => {
    const file = write('b.txt', 'one\nTWO\nthree\n');
    const r = await editFileLines(repo, { file, start: 2, end: 2, expected: 'two', text: '2' });
    expect(r.status).toBe(409);
    expect(fs.readFileSync(file, 'utf8')).toBe('one\nTWO\nthree\n');
  });

  it('refuses a file outside the session repositories, even through a symlink', async () => {
    const outside = path.join(T, 'outside.txt');
    fs.writeFileSync(outside, 'secret\n');
    fs.symlinkSync(outside, path.join(repo, 'link.txt'));
    for (const file of [outside, path.join(repo, 'link.txt'), 'relative.txt']) {
      const r = await editFileLines(repo, { file, start: 1, end: 1, expected: 'secret', text: 'x' });
      expect(r.status).toBe(403);
    }
    expect(fs.readFileSync(outside, 'utf8')).toBe('secret\n');
  });

  it('refuses a binary file and a malformed range', async () => {
    const bin = write('c.bin', Buffer.from([0x61, 0, 0x62, 0x0a]));
    expect((await editFileLines(repo, { file: bin, start: 1, end: 1, expected: 'a\0b', text: 'x' })).status).toBe(415);
    const file = write('d.txt', 'one\n');
    expect((await editFileLines(repo, { file, start: 2, end: 1, expected: '', text: 'x' })).status).toBe(400);
  });
});
