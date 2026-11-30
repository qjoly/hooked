// What the apps need to offer an update (GET /api/updates, docs/updates.md).
//
// The latest build is whatever the rolling `edge` pre-release says (its manifest.json, built from
// every merge to main). The service reads it once an hour and relays it, together with the build the
// service itself runs, so that an app can warn when the service is behind the build it offers.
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
const HEX64 = /^[0-9a-f]{64}$/;

// Pinned on globalThis, like the other registries: Vite re-executes this module on a back-end change.
const CACHE = Symbol.for('hooked.updates.cache');
const cache = () => (globalThis[CACHE] ??= { latest: null, error: null, checkedAt: null, fetchedAt: 0, attemptAt: 0, inflight: null, server: undefined });

export function updatesRepo() {
  const repo = process.env.HOOKED_UPDATES_REPO || 'qjoly/hooked';
  return /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo : 'qjoly/hooked';
}

const downloadBase = (repo) => `https://github.com/${repo}/releases/download/edge/`;
export const updatesManifestUrl = (repo = updatesRepo()) => `${downloadBase(repo)}manifest.json`;

const int = (v) => (Number.isInteger(v) && v >= 0 ? v : null);

/**
 * The `latest` of the answer from a manifest.json body, or null when it makes no sense. An asset is
 * kept only when it comes from this repository's own release downloads (so an app never gets a link
 * to anywhere else) and carries a SHA-256; the others are dropped, not fatal.
 */
export function normalizeManifest(raw, repo = updatesRepo()) {
  if (!raw || typeof raw !== 'object') return null;
  const commit = typeof raw.commit === 'string' ? raw.commit.trim() : '';
  const builtAt = int(raw.builtAt);
  if (!commit || builtAt === null) return null;
  const assets = {};
  for (const key of PLATFORMS) {
    const a = raw.assets && raw.assets[key];
    if (!a || typeof a.url !== 'string' || typeof a.sha256 !== 'string') continue;
    const sha256 = a.sha256.toLowerCase();
    if (!a.url.startsWith(downloadBase(repo)) || !HEX64.test(sha256)) continue;
    assets[key] = { name: typeof a.name === 'string' ? a.name : a.url.split('/').pop(), url: a.url, sha256, size: int(a.size) };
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

async function fetchManifest(fetchImpl, repo) {
  const res = await fetchImpl(updatesManifestUrl(repo), {
    redirect: 'follow',
    headers: { 'User-Agent': 'hooked', Accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const latest = normalizeManifest(await res.json(), repo);
  if (!latest) throw new Error('the pre-release manifest is not readable');
  return latest;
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
    checkedAt: c.checkedAt,
    error: c.error,
  });
  if (process.env.HOOKED_NO_UPDATE_CHECK === '1') return { ...answer(), latest: null, serverBehind: null };

  const t = now();
  const fresh = c.latest && t - c.fetchedAt < TTL_MS;
  const backoff = c.error && t - c.attemptAt < RETRY_MS;
  const forced = refresh && t - c.attemptAt >= REFRESH_MIN_MS;
  if ((fresh || backoff) && !forced) return answer();

  if (!c.inflight) {
    c.inflight = fetchManifest(fetchImpl, updatesRepo())
      .then((latest) => { c.latest = latest; c.error = null; c.fetchedAt = t; })
      .catch((e) => { c.error = e && e.message ? e.message : String(e); })
      .finally(() => { c.attemptAt = t; c.checkedAt = Math.floor(t / 1000); c.inflight = null; });
  }
  await c.inflight;
  return answer();
}
