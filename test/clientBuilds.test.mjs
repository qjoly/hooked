/*
 * Client builds made by the service (server/clientBuilds.js): a build is listed only when its manifest
 * and asset are there, files are found by platform and id (never by a path from the request), and a
 * build run publishes the asset with its checksum.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { listClientBuilds, clientBuildFile, clientBuildsState, startClientBuild, resetClientBuilds } from '../server/clientBuilds.js';

let dir;
let saved;

function put(platform, id, { manifest = {}, asset = 'MZ-binary' } = {}) {
  const d = path.join(dir, platform, id);
  fs.mkdirSync(d, { recursive: true });
  const name = 'hooked-desktop-windows-x64.exe';
  fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({ platform, id, commit: id.slice(0, 7), dirty: id.endsWith('-dirty'), builtAt: 1795000000, date: '2026-11-28', name, size: 9, sha256: 'ab'.repeat(32), ...manifest }));
  if (asset != null) fs.writeFileSync(path.join(d, name), asset);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-cb-'));
  saved = process.env.HOOKED_CLIENT_BUILDS_DIR;
  process.env.HOOKED_CLIENT_BUILDS_DIR = dir;
  resetClientBuilds();
});
afterEach(() => {
  if (saved === undefined) delete process.env.HOOKED_CLIENT_BUILDS_DIR;
  else process.env.HOOKED_CLIENT_BUILDS_DIR = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('listing', () => {
  it('lists builds newest first with their download url', () => {
    put('windows-x64', 'abc1234', { manifest: { builtAt: 10 } });
    put('windows-x64', 'def5678-dirty', { manifest: { builtAt: 20 } });
    const list = listClientBuilds('windows-x64');
    expect(list.map((b) => b.id)).toEqual(['def5678-dirty', 'abc1234']);
    expect(list[0].url).toBe('/api/client-builds/file?platform=windows-x64&id=def5678-dirty');
  });
  it('ignores folders that are not a build id or whose manifest disagrees', () => {
    put('windows-x64', 'abc1234');
    fs.mkdirSync(path.join(dir, 'windows-x64', 'not-an-id'));
    put('windows-x64', 'bbbbbbb', { manifest: { id: 'ccccccc' } });
    expect(listClientBuilds().map((b) => b.id)).toEqual(['abc1234']);
  });
  it('says what can be built', () => {
    expect(clientBuildsState().targets.map((t) => t.platform)).toEqual(['windows-x64', 'linux-x64']);
  });
});

describe('files', () => {
  it('finds a build by platform and id', () => {
    put('windows-x64', 'abc1234');
    expect(clientBuildFile('windows-x64', 'abc1234')).toMatchObject({ name: 'hooked-desktop-windows-x64.exe', size: 9 });
  });
  it('never follows a path from the request', () => {
    put('windows-x64', 'abc1234');
    for (const [p, id] of [['../etc', 'abc1234'], ['windows-x64', '../abc1234'], ['windows-x64', 'abc1234/..'], ['macos-arm64', 'abc1234'], ['windows-x64', 'zzzzzzz']]) {
      expect(clientBuildFile(p, id)).toBeNull();
    }
  });
  it('serves nothing when the asset is missing', () => {
    put('windows-x64', 'abc1234', { asset: null });
    expect(clientBuildFile('windows-x64', 'abc1234')).toBeNull();
  });
});

describe('building', () => {
  it('refuses a platform it cannot build', async () => {
    await expect(startClientBuild('macos-arm64', { root: dir })).rejects.toMatchObject({ code: 'unknown_platform' });
  });
  it('builds HEAD of a checkout and publishes the asset with its checksum', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-cb-repo-'));
    const sh = (...a) => execFileSync('git', ['-C', root, ...a], { stdio: 'pipe' });
    sh('init', '-q');
    sh('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    // A fake `cargo` on the login shell's PATH is not reliable: use a fake home with a profile.
    const bin = path.join(root, 'bin');
    fs.mkdirSync(path.join(root, 'desktop/target/release'), { recursive: true });
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'cargo'), '#!/bin/sh\nprintf bin > target/release/hooked-rune\n', { mode: 0o755 });
    const oldPath = process.env.PATH;
    const oldShell = process.env.SHELL;
    process.env.PATH = `${bin}:${oldPath}`;
    process.env.SHELL = '/bin/sh';
    try {
      const job = await startClientBuild('linux-x64', { root });
      expect(job.status).toBe('building');
      for (let i = 0; i < 100 && clientBuildsState().jobs[0].status === 'building'; i++) await new Promise((r) => setTimeout(r, 50));
      expect(clientBuildsState().jobs[0]).toMatchObject({ status: 'done', error: null });
      const [b] = listClientBuilds('linux-x64');
      expect(b).toMatchObject({ name: 'hooked-desktop-linux-x64.tar.gz', dirty: false });
      expect(b.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(clientBuildFile('linux-x64', b.id)).not.toBeNull();
    } finally {
      process.env.PATH = oldPath;
      if (oldShell === undefined) delete process.env.SHELL;
      else process.env.SHELL = oldShell;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
