/*
 * Updates (server/updates.js, docs/updates.md): what the service relays of the `edge` pre-release,
 * which links it refuses, when it says it is behind, and that a failed fetch never costs the last
 * good answer.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { normalizeManifest, normalizeIndex, isServerBehind, serverBuild, updatesInfo, resetUpdatesCache } from '../server/updates.js';

const REPO = 'qjoly/hooked';
const BASE = `https://github.com/${REPO}/releases/download/edge/`;
const HEX = 'ab'.repeat(32);

const manifest = (over = {}) => ({
  commit: '76aa759',
  build: 1234,
  builtAt: 1795000000,
  date: '2026-11-30',
  assets: {
    android: { name: 'hooked-android.apk', url: `${BASE}hooked-android.apk`, sha256: HEX, size: 42 },
    'windows-x64': { name: 'hooked-desktop-windows-x64.exe', url: `${BASE}hooked-desktop-windows-x64.exe`, sha256: HEX.toUpperCase(), size: 7 },
  },
  ...over,
});

const reply = (body, status = 200) => async () => ({ ok: status < 400, status, json: async () => body });

let saved;
beforeEach(() => {
  saved = { ...process.env };
  delete process.env.HOOKED_UPDATES_REPO;
  delete process.env.HOOKED_NO_UPDATE_CHECK;
  process.env.HOOKED_BUILD_COMMIT = '70aa759';
  process.env.HOOKED_BUILD_TIME = '1794000000';
  process.env.HOOKED_BUILD_NUMBER = '1200';
  resetUpdatesCache();
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  resetUpdatesCache();
});

describe('normalizeManifest', () => {
  it('keeps what the manifest says and adds the release page', () => {
    const latest = normalizeManifest(manifest(), REPO);
    expect(latest).toMatchObject({ commit: '76aa759', build: 1234, builtAt: 1795000000, date: '2026-11-30', releaseUrl: `https://github.com/${REPO}/releases/tag/edge` });
    expect(latest.assets.android).toEqual({ name: 'hooked-android.apk', url: `${BASE}hooked-android.apk`, sha256: HEX, size: 42 });
  });
  it('points the downloads at the build’s own release when the manifest names it', () => {
    const latest = normalizeManifest(manifest({ tag: 'build-1234' }), REPO);
    expect(latest.assets.android.url).toBe(`https://github.com/${REPO}/releases/download/build-1234/hooked-android.apk`);
    expect(normalizeManifest(manifest({ tag: 'edge' }), REPO).assets.android.url).toBe(`${BASE}hooked-android.apk`);
  });
  it('lowercases the checksum', () => {
    expect(normalizeManifest(manifest(), REPO).assets['windows-x64'].sha256).toBe(HEX);
  });
  it('drops an asset that is not one of this repository’s release downloads, or has no good checksum', () => {
    const m = manifest();
    m.assets.android.url = 'https://evil.example/hooked-android.apk';
    m.assets['windows-x64'].sha256 = 'nope';
    m.assets.ios = { name: 'x', url: `${BASE}x.ipa`, sha256: HEX };
    m.assets.beos = { name: 'x', url: `${BASE}x`, sha256: HEX };
    const latest = normalizeManifest(m, REPO);
    expect(Object.keys(latest.assets)).toEqual(['ios']);
    expect(latest.assets.ios.size).toBeNull();
  });
  it('refuses a download from another repository', () => {
    const m = manifest();
    m.assets.android.url = 'https://github.com/someone/else/releases/download/edge/hooked-android.apk';
    expect(normalizeManifest(m, REPO).assets).not.toHaveProperty('android');
  });
  it('refuses a manifest with no commit or no time', () => {
    expect(normalizeManifest(manifest({ commit: '' }), REPO)).toBeNull();
    expect(normalizeManifest(manifest({ builtAt: 'yesterday' }), REPO)).toBeNull();
    expect(normalizeManifest(null, REPO)).toBeNull();
    expect(normalizeManifest('text', REPO)).toBeNull();
  });
  it('tolerates a missing build number and missing assets', () => {
    const latest = normalizeManifest({ commit: 'abc1234', builtAt: 5 }, REPO);
    expect(latest.build).toBeNull();
    expect(latest.assets).toEqual({});
  });
});

describe('isServerBehind', () => {
  const latest = { commit: '76aa759', builtAt: 200 };
  it('is true when the latest build is later and from another commit', () => {
    expect(isServerBehind({ commit: '70aa759', builtAt: 100 }, latest)).toBe(true);
  });
  it('is false on the same commit, whatever the length of the hash', () => {
    expect(isServerBehind({ commit: '76aa759', builtAt: 100 }, latest)).toBe(false);
    expect(isServerBehind({ commit: '76aa759ffffffff', builtAt: null }, latest)).toBe(false);
  });
  it('is false for a service that is ahead of the pre-release', () => {
    expect(isServerBehind({ commit: '99ff999', builtAt: 300 }, latest)).toBe(false);
  });
  it('is null when either side is unknown', () => {
    expect(isServerBehind(null, latest)).toBeNull();
    expect(isServerBehind({ commit: '70aa759', builtAt: 100 }, null)).toBeNull();
    expect(isServerBehind({ commit: '70aa759', builtAt: null }, latest)).toBeNull();
  });
});

describe('updatesInfo', () => {
  it('relays the latest build with the service’s own, and says whether it is behind', async () => {
    const info = await updatesInfo({ fetchImpl: reply(manifest()), now: () => 1795000500_000 });
    expect(info.latest.commit).toBe('76aa759');
    expect(info.server).toEqual({ commit: '70aa759', builtAt: 1794000000, build: 1200 });
    expect(info.serverBehind).toBe(true);
    expect(info.checkedAt).toBe(1795000500);
    expect(info.error).toBeNull();
  });
  it('fetches once an hour, not per request', async () => {
    let calls = 0;
    const fetchImpl = async (u) => { if (u.endsWith('manifest.json')) calls++; return reply(manifest())(); };
    let t = 1_000_000;
    await updatesInfo({ fetchImpl, now: () => t });
    await updatesInfo({ fetchImpl, now: () => (t += 59 * 60 * 1000) });
    expect(calls).toBe(1);
    await updatesInfo({ fetchImpl, now: () => (t += 2 * 60 * 1000) });
    expect(calls).toBe(2);
  });
  it('shares one fetch between concurrent requests', async () => {
    let calls = 0;
    const fetchImpl = async (u) => { if (u.endsWith('manifest.json')) calls++; await new Promise((r) => setTimeout(r, 20)); return reply(manifest())(); };
    await Promise.all([updatesInfo({ fetchImpl }), updatesInfo({ fetchImpl }), updatesInfo({ fetchImpl })]);
    expect(calls).toBe(1);
  });
  it('fetches again on refresh, but not more than every 30 seconds', async () => {
    let calls = 0;
    const fetchImpl = async (u) => { if (u.endsWith('manifest.json')) calls++; return reply(manifest())(); };
    let t = 1_000_000;
    await updatesInfo({ fetchImpl, now: () => t });
    await updatesInfo({ fetchImpl, now: () => (t += 5_000), refresh: true });
    expect(calls).toBe(1);
    await updatesInfo({ fetchImpl, now: () => (t += 30_000), refresh: true });
    expect(calls).toBe(2);
  });
  it('keeps the last good answer when a refresh fails, and says why', async () => {
    let t = 1_000_000;
    await updatesInfo({ fetchImpl: reply(manifest()), now: () => t });
    const info = await updatesInfo({ fetchImpl: reply({}, 503), now: () => (t += 61 * 60 * 1000) });
    expect(info.latest.commit).toBe('76aa759');
    expect(info.error).toBe('GitHub answered 503');
  });
  it('answers with no latest when GitHub was never reached, and waits before trying again', async () => {
    let calls = 0;
    const fetchImpl = async (u) => { if (u.endsWith('manifest.json')) calls++; throw new Error('offline'); };
    let t = 1_000_000;
    const info = await updatesInfo({ fetchImpl, now: () => t });
    expect(info).toMatchObject({ latest: null, serverBehind: null, error: 'offline' });
    await updatesInfo({ fetchImpl, now: () => (t += 60_000) });
    expect(calls).toBe(1);
    await updatesInfo({ fetchImpl, now: () => (t += 5 * 60_000) });
    expect(calls).toBe(2);
  });
  it('treats an unreadable manifest as a failure', async () => {
    const info = await updatesInfo({ fetchImpl: reply({ commit: 'x' }) });
    expect(info.latest).toBeNull();
    expect(info.error).toMatch(/not readable/);
  });
  it('does not call GitHub when the check is turned off', async () => {
    process.env.HOOKED_NO_UPDATE_CHECK = '1';
    let calls = 0;
    const info = await updatesInfo({ fetchImpl: async () => { calls++; return reply(manifest())(); } });
    expect(calls).toBe(0);
    expect(info).toMatchObject({ latest: null, serverBehind: null });
  });
  it('reads the repository from HOOKED_UPDATES_REPO', async () => {
    process.env.HOOKED_UPDATES_REPO = 'someone/fork';
    const urls = [];
    await updatesInfo({ fetchImpl: async (u) => { urls.push(u); return reply({})(); } });
    expect(urls.sort()).toEqual([
      'https://github.com/someone/fork/releases/download/edge/index.json',
      'https://github.com/someone/fork/releases/download/edge/manifest.json',
    ]);
  });
});

const BUILD_BASE = (tag) => `https://github.com/${REPO}/releases/download/${tag}/`;
const entry = (build, over = {}) => ({
  tag: `build-${build}`,
  build,
  commit: `c${build}`.padEnd(7, '0'),
  builtAt: 1795000000 + build,
  date: '2026-11-30',
  assets: { android: { name: 'hooked-android.apk', url: `${BUILD_BASE(`build-${build}`)}hooked-android.apk`, sha256: HEX, size: 42 } },
  ...over,
});

describe('normalizeIndex', () => {
  it('lists the kept builds newest first, with the page of each release', () => {
    const list = normalizeIndex({ releases: [entry(10), entry(12), entry(11)] }, REPO);
    expect(list.map((r) => r.build)).toEqual([12, 11, 10]);
    expect(list[0]).toMatchObject({ tag: 'build-12', commit: 'c120000', builtAt: 1795000012, date: '2026-11-30', releaseUrl: `https://github.com/${REPO}/releases/tag/build-12` });
    expect(list[0].assets.android.url).toBe(`${BUILD_BASE('build-12')}hooked-android.apk`);
  });
  it('skips an entry without a build tag, a commit, a time or a build number, and keeps the others', () => {
    const list = normalizeIndex({ releases: [entry(1, { tag: 'edge' }), entry(2, { tag: 'build-x' }), entry(3, { commit: '' }), entry(4, { builtAt: 'later' }), entry(5, { build: null }), null, 'text', entry(6)] }, REPO);
    expect(list.map((r) => r.build)).toEqual([6]);
  });
  it('keeps an asset only when it is a download of its own release', () => {
    const e = entry(7);
    e.assets.ios = { name: 'x.ipa', url: `${BUILD_BASE('build-8')}x.ipa`, sha256: HEX };
    e.assets['windows-x64'] = { name: 'x.exe', url: `${BUILD_BASE('edge')}x.exe`, sha256: HEX };
    e.assets['linux-x64'] = { name: 'x.tgz', url: 'https://github.com/someone/else/releases/download/build-7/x.tgz', sha256: HEX };
    e.assets['macos-arm64'] = { name: 'x.zip', url: `${BUILD_BASE('build-7')}x.zip`, sha256: 'nope' };
    expect(Object.keys(normalizeIndex({ releases: [e] }, REPO)[0].assets)).toEqual(['android']);
  });
  it('is empty for anything that is not an index', () => {
    for (const raw of [null, undefined, 'x', {}, { releases: 'no' }, { releases: {} }]) expect(normalizeIndex(raw, REPO)).toEqual([]);
  });
  it('does not believe an index past 30 builds', () => {
    const many = { releases: Array.from({ length: 50 }, (_, i) => entry(i + 1)) };
    const list = normalizeIndex(many, REPO);
    expect(list).toHaveLength(30);
    expect(list[0].build).toBe(50);
  });
});

describe('updatesInfo and the kept builds', () => {
  const answering = (index) => async (u) => (u.endsWith('index.json') ? index() : reply(manifest())());
  it('relays the kept builds next to the latest one', async () => {
    const info = await updatesInfo({ fetchImpl: answering(reply({ releases: [entry(1233), entry(1234)] })) });
    expect(info.latest.commit).toBe('76aa759');
    expect(info.releases.map((r) => r.build)).toEqual([1234, 1233]);
  });
  it('has no builds yet when the index is not published, and still has the latest', async () => {
    const info = await updatesInfo({ fetchImpl: answering(reply({}, 404)) });
    expect(info.latest.commit).toBe('76aa759');
    expect(info.releases).toEqual([]);
    expect(info.error).toBeNull();
  });
  it('keeps the last good list when the index fails later, without an error', async () => {
    let t = 1_000_000;
    await updatesInfo({ fetchImpl: answering(reply({ releases: [entry(5)] })), now: () => t });
    const info = await updatesInfo({ fetchImpl: answering(reply({}, 503)), now: () => (t += 61 * 60 * 1000) });
    expect(info.releases.map((r) => r.build)).toEqual([5]);
    expect(info.error).toBeNull();
  });
  it('lists nothing when the check is turned off', async () => {
    process.env.HOOKED_NO_UPDATE_CHECK = '1';
    const info = await updatesInfo({ fetchImpl: answering(reply({ releases: [entry(1)] })) });
    expect(info.releases).toEqual([]);
  });
});

describe('serverBuild', () => {
  let repo;
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }, encoding: 'utf8' }).trim();
  const commit = (msg, date) => {
    fs.writeFileSync(path.join(repo, 'f'), msg);
    git('add', '.');
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', msg], { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
    return git('rev-parse', 'HEAD');
  };
  let first;

  beforeEach(() => {
    delete process.env.HOOKED_BUILD_COMMIT;
    delete process.env.HOOKED_BUILD_TIME;
    delete process.env.HOOKED_BUILD_NUMBER;
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-updates-'));
    git('init', '-q');
    first = commit('one', '2026-11-01T10:00:00Z');
    commit('two', '2026-11-02T10:00:00Z');
  });
  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  it('reads HEAD of the checkout when running from source', async () => {
    const b = await serverBuild({ root: repo, dev: true });
    expect(b.commit).toBe(git('rev-parse', '--short=7', 'HEAD'));
    expect(b.builtAt).toBe(Date.parse('2026-11-02T10:00:00Z') / 1000);
    expect(b.build).toBe(2);
  });
  it('reads the build stamp, not HEAD, when running a build', async () => {
    fs.mkdirSync(path.join(repo, 'build'));
    fs.writeFileSync(path.join(repo, 'build', '.hooked-src-commit'), first + '\n');
    const b = await serverBuild({ root: repo, dev: false });
    expect(b.commit).toBe(first.slice(0, 7));
    expect(b.builtAt).toBe(Date.parse('2026-11-01T10:00:00Z') / 1000);
    expect(b.build).toBe(1);
  });
  it('falls back to HEAD when a build has no stamp', async () => {
    expect((await serverBuild({ root: repo, dev: false })).build).toBe(2);
  });
  it('is null outside a git checkout', async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-plain-'));
    try {
      expect(await serverBuild({ root: plain, dev: true })).toBeNull();
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });
  it('trusts the environment of an image built with no .git', async () => {
    process.env.HOOKED_BUILD_COMMIT = 'abcdef0123456789';
    process.env.HOOKED_BUILD_TIME = '1795000000';
    expect(await serverBuild({ root: repo })).toEqual({ commit: 'abcdef0', builtAt: 1795000000, build: null });
  });
});
