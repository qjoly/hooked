// What the apps need to offer an update (GET /api/updates, docs/updates.md).
//
// The latest build is whatever the rolling `edge` pre-release says (its manifest.json, built from
// every merge to main), and the builds kept for good are listed in its index.json. The service reads
// both once an hour and relays them, together with the build the service itself runs, so that an app
// can warn when the service is behind the build it offers.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveGitRoot } from './gitOps.js';

const run = promisify(execFile);

const TTL_MS = 60 * 60 * 1000;
// After a failed fetch, try again at most this often, so an offline service does not retry per request.
const RETRY_MS = 5 * 60 * 1000;
// `?refresh=1` forces a fetch, but not more often than this: a client looping on it must not hammer GitHub.
const REFRESH_MIN_MS = 30 * 1000;
const FETCH_TIMEOUT_MS = 10 * 1000;
const PLATFORMS = ['macos-arm64', 'windows-x64', 'linux-x64', 'android', 'ios'];
// What the index may list: the workflow keeps 20, a bigger index is not believed past this.
const MAX_RELEASES = 30;
const HEX64 = /^[0-9a-f]{64}$/;

// Pinned on globalThis, like the other registries: Vite re-executes this module on a back-end change.
const CACHE = Symbol.for('hooked.updates.cache');
const cache = () => (globalThis[CACHE] ??= { latest: null, releases: [], error: null, checkedAt: null, fetchedAt: 0, attemptAt: 0, inflight: null, server: undefined });

export function updatesRepo() {
  const repo = process.env.HOOKED_UPDATES_REPO || 'qjoly/hooked';
  return /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo : 'qjoly/hooked';
}

const downloadBase = (repo, tag = 'edge') => `https://github.com/${repo}/releases/download/${tag}/`;
export const updatesManifestUrl = (repo = updatesRepo()) => `${downloadBase(repo)}manifest.json`;
export const updatesIndexUrl = (repo = updatesRepo()) => `${downloadBase(repo)}index.json`;

const int = (v) => (Number.isInteger(v) && v >= 0 ? v : null);

// The platforms of a manifest or index entry that can be downloaded. An asset is kept only when it
// comes from the given release's own downloads in this repository (so an app never gets a link to
// anywhere else) and carries a SHA-256; the others are dropped, not fatal.
function normalizeAssets(raw, base) {
  const assets = {};
  for (const key of PLATFORMS) {
    const a = raw && raw[key];
    if (!a || typeof a.url !== 'string' || typeof a.sha256 !== 'string') continue;
    const sha256 = a.sha256.toLowerCase();
    if (!a.url.startsWith(base) || !HEX64.test(sha256)) continue;
    assets[key] = { name: typeof a.name === 'string' ? a.name : a.url.split('/').pop(), url: a.url, sha256, size: int(a.size) };
  }
  return assets;
}

/** The `latest` of the answer from a manifest.json body, or null when it makes no sense. */
export function normalizeManifest(raw, repo = updatesRepo()) {
  if (!raw || typeof raw !== 'object') return null;
  const commit = typeof raw.commit === 'string' ? raw.commit.trim() : '';
  const builtAt = int(raw.builtAt);
  if (!commit || builtAt === null) return null;
  const assets = normalizeAssets(raw.assets, downloadBase(repo));
  // `edge` is replaced in place on every merge, while this answer is cached for an hour: a link to
  // it can serve a newer file than the checksum names. Point each download at the build's own
  // immutable `build-<N>` release instead, when the manifest names it.
  const tag = typeof raw.tag === 'string' && /^build-\d+$/.test(raw.tag) ? raw.tag : null;
  if (tag) {
    for (const a of Object.values(assets)) a.url = downloadBase(repo, tag) + a.url.slice(downloadBase(repo).length);
  }
  return {
    commit,
    build: int(raw.build),
    builtAt,
    date: typeof raw.date === 'string' ? raw.date : '',
    releaseUrl: `https://github.com/${repo}/releases/tag/edge`,
    assets,
  };
}

/**
 * The `releases` of the answer from an index.json body: the builds kept for good, newest first. An
 * entry needs a `build-<N>` tag, a commit, a time and a build number; its assets must be downloads of
 * its own release. Anything else is skipped, so a bad entry never costs the others.
 */
export function normalizeIndex(raw, repo = updatesRepo()) {
  const list = raw && Array.isArray(raw.releases) ? raw.releases : [];
  const out = [];
  for (const r of list) {
    if (!r || typeof r !== 'object' || typeof r.tag !== 'string' || !/^build-\d+$/.test(r.tag)) continue;
    const commit = typeof r.commit === 'string' ? r.commit.trim() : '';
    const build = int(r.build);
    const builtAt = int(r.builtAt);
    if (!commit || build === null || builtAt === null) continue;
    out.push({
      tag: r.tag,
      build,
      commit,
      builtAt,
      date: typeof r.date === 'string' ? r.date : '',
      releaseUrl: `https://github.com/${repo}/releases/tag/${r.tag}`,
      assets: normalizeAssets(r.assets, downloadBase(repo, r.tag)),
    });
  }
  return out.sort((x, y) => y.build - x.build).slice(0, MAX_RELEASES);
}

const sameCommit = (a, b) => !!a && !!b && (a.startsWith(b) || b.startsWith(a));

/** True when the service runs an older build than `latest`, false when it does not, null when either is unknown. */
export function isServerBehind(server, latest) {
  if (!server || !latest) return null;
  if (sameCommit(server.commit, latest.commit)) return false;
  if (server.builtAt == null) return null;
  return latest.builtAt > server.builtAt;
}

async function git(root, args) {
  try {
    return (await run('git', ['-C', root, ...args], { timeout: 5000 })).stdout.trim();
  } catch {
    return null;
  }
}

// Under Vite the code is the checkout's HEAD; under `node build` it is what was built, which the
// build stamp records (deploy/service-run.sh, the `build` task), and which may lag behind HEAD.
const underVite = () => process.env.HOOKED_MODE === 'dev' || /[\\/]vite[\\/]/.test(process.argv[1] || '');

/**
 * The build this service runs: { commit, builtAt, build } (any of builtAt and build may be null), or
 * null when it cannot tell. HOOKED_BUILD_COMMIT (and _TIME, _NUMBER) say it outright, for an image
 * built with no .git.
 */
export async function serverBuild({ root, dev = underVite() } = {}) {
  const env = process.env;
  if (env.HOOKED_BUILD_COMMIT) {
    return { commit: env.HOOKED_BUILD_COMMIT.slice(0, 7), builtAt: int(Number(env.HOOKED_BUILD_TIME)), build: int(Number(env.HOOKED_BUILD_NUMBER)) };
  }
  root ??= await resolveGitRoot();
  if (!root) return null;
  let rev = 'HEAD';
  if (!dev) {
    try {
      const stamped = fs.readFileSync(path.join(root, 'build', '.hooked-src-commit'), 'utf8').trim();
      if (/^[0-9a-f]{7,40}$/.test(stamped)) rev = stamped;
    } catch { /* no stamp: HEAD */ }
  }
  const commit = await git(root, ['rev-parse', '--short=7', `${rev}^{commit}`]);
  if (!commit) return null;
  const time = await git(root, ['log', '-1', '--format=%ct', rev]);
  // A shallow clone counts a short history: no build number is better than a wrong one.
  const shallow = await git(root, ['rev-parse', '--is-shallow-repository']);
  const count = shallow === 'false' ? await git(root, ['rev-list', '--count', rev]) : null;
  return { commit, builtAt: time ? int(Number(time)) : null, build: count ? int(Number(count)) : null };
}

async function fetchJson(fetchImpl, url) {
  const res = await fetchImpl(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'hooked', Accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return res.json();
}

async function fetchManifest(fetchImpl, repo) {
  const latest = normalizeManifest(await fetchJson(fetchImpl, updatesManifestUrl(repo)), repo);
  if (!latest) throw new Error('the pre-release manifest is not readable');
  return latest;
}

// The index is a nicety: it is missing before the first publish that writes it, and its failure must
// not cost the latest build. `null` says it could not be read, so the last good list is kept.
async function fetchIndex(fetchImpl, repo) {
  try {
    return normalizeIndex(await fetchJson(fetchImpl, updatesIndexUrl(repo)), repo);
  } catch {
    return null;
  }
}

/** Forget what was fetched (tests). */
export function resetUpdatesCache() {
  delete globalThis[CACHE];
}

/**
 * The answer of GET /api/updates. `fetchImpl` and `now` are injectable for the tests.
 * It never throws: a failed fetch keeps the last good `latest` and says why in `error`.
 */
export async function updatesInfo({ refresh = false, fetchImpl = fetch, now = Date.now, root } = {}) {
  const c = cache();
  if (c.server === undefined) c.server = await serverBuild({ root }).catch(() => null);
  const answer = () => ({
    latest: c.latest,
    server: c.server,
    serverBehind: isServerBehind(c.server, c.latest),
    releases: c.releases,
    checkedAt: c.checkedAt,
    error: c.error,
  });
  if (process.env.HOOKED_NO_UPDATE_CHECK === '1') return { ...answer(), latest: null, serverBehind: null, releases: [] };

  const t = now();
  const fresh = c.latest && t - c.fetchedAt < TTL_MS;
  const backoff = c.error && t - c.attemptAt < RETRY_MS;
  const forced = refresh && t - c.attemptAt >= REFRESH_MIN_MS;
  if ((fresh || backoff) && !forced) return answer();

  if (!c.inflight) {
    const repo = updatesRepo();
    c.inflight = Promise.all([fetchManifest(fetchImpl, repo), fetchIndex(fetchImpl, repo)])
      .then(([latest, releases]) => { c.latest = latest; if (releases) c.releases = releases; c.error = null; c.fetchedAt = t; })
      .catch((e) => { c.error = e && e.message ? e.message : String(e); })
      .finally(() => { c.attemptAt = t; c.checkedAt = Math.floor(t / 1000); c.inflight = null; });
  }
  await c.inflight;
  return answer();
}
