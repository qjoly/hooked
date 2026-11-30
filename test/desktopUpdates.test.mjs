/*
 * Desktop updates (server/desktopUpdates.js): the service offers a build only when it holds a manifest
 * and the binary, passes the checksum on only when its file is there, and never serves a path taken
 * from the request.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { desktopLatest, desktopFile, parseSha256 } from '../server/desktopUpdates.js';

const HEX = 'ab'.repeat(32);
let dir;
let saved;

function publish({ manifest = { commit: 'abc1234', builtAt: 1795000000, date: '2026-11-28' }, binary = 'MZ-binary', sha = `${HEX}  hooked-rune.exe\n` } = {}) {
  const d = path.join(dir, 'windows-x64');
  fs.mkdirSync(d, { recursive: true });
  if (manifest) fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify(manifest));
  if (binary != null) fs.writeFileSync(path.join(d, 'hooked-rune.exe'), binary);
  if (sha != null) fs.writeFileSync(path.join(d, 'hooked-rune.exe.sha256'), sha);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-desktop-'));
  saved = process.env.HOOKED_DESKTOP_BUILDS_DIR;
  process.env.HOOKED_DESKTOP_BUILDS_DIR = dir;
});
afterEach(() => {
  if (saved === undefined) delete process.env.HOOKED_DESKTOP_BUILDS_DIR;
  else process.env.HOOKED_DESKTOP_BUILDS_DIR = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('parseSha256', () => {
  it('reads sha256sum output and a bare digest', () => {
    expect(parseSha256(`${HEX.toUpperCase()}  hooked-rune.exe\n`)).toBe(HEX);
    expect(parseSha256(HEX)).toBe(HEX);
  });
  it('refuses anything else', () => {
    expect(parseSha256('')).toBeNull();
    expect(parseSha256('abc')).toBeNull();
    expect(parseSha256(HEX + 'ff')).toBeNull();
  });
});

describe('desktopLatest', () => {
  it('offers nothing without a build', () => {
    expect(desktopLatest('windows-x64')).toBeNull();
  });
  it('describes the build it holds', () => {
    publish();
    expect(desktopLatest('windows-x64')).toEqual({
      platform: 'windows-x64', commit: 'abc1234', builtAt: 1795000000, date: '2026-11-28',
      size: 9, file: 'hooked-rune.exe', sha256: HEX,
    });
  });
  it('passes the checksum on only when its file is there', () => {
    publish({ sha: null });
    expect(desktopLatest('windows-x64').sha256).toBeNull();
  });
  it('offers nothing without the binary or with a broken manifest', () => {
    publish({ binary: null });
    expect(desktopLatest('windows-x64')).toBeNull();
    fs.rmSync(path.join(dir, 'windows-x64'), { recursive: true });
    publish({ manifest: { commit: '', builtAt: 1 } });
    expect(desktopLatest('windows-x64')).toBeNull();
    fs.writeFileSync(path.join(dir, 'windows-x64', 'manifest.json'), '{nope');
    expect(desktopLatest('windows-x64')).toBeNull();
  });
  it('knows its platforms and nothing else', () => {
    publish();
    for (const p of ['', '..', '../windows-x64', 'windows-x64/..', 'linux-x64', null, undefined, 'WINDOWS-X64']) {
      expect(desktopLatest(p)).toBeNull();
    }
  });
});

describe('desktopFile', () => {
  it('serves the binary by default and the checksum on request', () => {
    publish();
    expect(desktopFile('windows-x64')).toMatchObject({ name: 'hooked-rune.exe', size: 9 });
    expect(desktopFile('windows-x64', 'binary').name).toBe('hooked-rune.exe');
    expect(desktopFile('windows-x64', 'sha256').name).toBe('hooked-rune.exe.sha256');
  });
  it('has no checksum to serve when its file is missing', () => {
    publish({ sha: null });
    expect(desktopFile('windows-x64', 'sha256')).toBeNull();
    expect(desktopFile('windows-x64', 'binary')).not.toBeNull();
  });
  it('serves nothing else', () => {
    publish();
    expect(desktopFile('windows-x64', 'manifest.json')).toBeNull();
    expect(desktopFile('windows-x64', '../x')).toBeNull();
    expect(desktopFile('../etc', 'binary')).toBeNull();
  });
});
