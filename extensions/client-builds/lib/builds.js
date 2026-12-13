// Client builds made by the service, from the checkout it runs, on demand.
//
// A build lives in `<dir>/<platform>/<id>/` (`dir` is the extension's data folder):
//   <asset>        the download, named like the pre-release's asset for that platform
//   manifest.json  { platform, id, commit, dirty, builtAt, date, name, size, sha256 }
// `id` is the short commit, followed by `-dirty` when the checkout had uncommitted changes (that build
// is replaced by the next dirty one). Only HEAD of the checkout can be built: the service builds
// what is in its folder. macOS and iOS cannot be built on the machines the service runs on.
// The build runs in a child process with its output in a log file, one at a time per platform.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

// `command` runs in `cwd` (relative to the checkout) through the login shell, since the service's own
// PATH is minimal. `output` is what it leaves behind; `pack` turns it into the asset.
export const CLIENT_TARGETS = {
  'windows-x64': {
    name: 'hooked-desktop-windows-x64.exe',
    command: 'mise run desktop-windows',
    output: 'desktop/target/x86_64-pc-windows-gnu/release/hooked-rune.exe',
  },
  'linux-x64': {
    name: 'hooked-desktop-linux-x64.tar.gz',
    command: 'cargo build -p hooked-rune --release',
    cwd: 'desktop',
    output: 'desktop/target/release/hooked-rune',
    tar: 'hooked-rune',
  },
};

const ID = /^[0-9a-f]{7}(-dirty)?$/;
const REG = Symbol.for('hooked.clientBuilds.jobs');
const jobs = () => (globalThis[REG] ??= new Map());

// Where builds live and which checkout they are built from: set by the extension at start (they
// come from `ctx`, which is all an extension may import from the core).
const conf = { dir: null, gitRoot: async () => null };
export function configureClientBuilds({ dir, gitRoot } = {}) {
  if (dir) conf.dir = dir;
  if (gitRoot) conf.gitRoot = gitRoot;
}
export const clientBuildsDir = () => conf.dir;

const targetOf = (platform) => (typeof platform === 'string' && Object.hasOwn(CLIENT_TARGETS, platform) ? CLIENT_TARGETS[platform] : null);
const buildDir = (platform, id) => path.join(clientBuildsDir(), platform, id);

const readManifest = (platform, id) => {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(buildDir(platform, id), 'manifest.json'), 'utf8'));
    return m && m.platform === platform && m.id === id && typeof m.name === 'string' ? m : null;
  } catch {
    return null;
  }
};

/** The builds the service holds, newest first: the manifests of every platform (or of one). */
export function listClientBuilds(platform) {
  const out = [];
  for (const p of platform ? [platform] : Object.keys(CLIENT_TARGETS)) {
    if (!targetOf(p)) continue;
    let ids = [];
    try {
      ids = fs.readdirSync(path.join(clientBuildsDir(), p));
    } catch { /* nothing built yet */ }
    for (const id of ids) {
      const m = ID.test(id) ? readManifest(p, id) : null;
      if (!m) continue;
      out.push({ ...m, url: `/api/client-builds/file?platform=${p}&id=${id}` });
    }
  }
  return out.sort((a, b) => b.builtAt - a.builtAt);
}

/** The file of a build: { path, name, size }, or null. Never a path taken from the request. */
export function clientBuildFile(platform, id) {
  if (!targetOf(platform) || typeof id !== 'string' || !ID.test(id)) return null;
  const m = readManifest(platform, id);
  if (!m) return null;
  const file = path.join(buildDir(platform, id), path.basename(m.name));
  try {
    const st = fs.statSync(file);
    return st.isFile() ? { path: file, name: m.name, size: st.size } : null;
  } catch {
    return null;
  }
}

const jobView = (j) => ({
  platform: j.platform,
  status: j.status,
  commit: j.commit,
  dirty: j.dirty,
  startedAt: j.startedAt,
  endedAt: j.endedAt ?? null,
  error: j.error ?? null,
  log: tail(j.logFile),
});

function tail(file, bytes = 4000) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const { size } = fs.fstatSync(fd);
      const buf = Buffer.alloc(Math.min(size, bytes));
      fs.readSync(fd, buf, 0, buf.length, size - buf.length);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/** What the service can build, and where each build stands: { targets, jobs, builds }. */
export function clientBuildsState() {
  return {
    targets: Object.entries(CLIENT_TARGETS).map(([platform, t]) => ({ platform, name: t.name })),
    jobs: [...jobs().values()].map(jobView),
    builds: listClientBuilds(),
  };
}

async function git(root, args) {
  return (await run('git', ['-C', root, ...args], { timeout: 10000 })).stdout.trim();
}

const sha256 = (file) =>
  new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });

async function publish(job, target) {
  const out = path.join(job.root, target.output);
  if (!fs.statSync(out).isFile()) throw new Error(`the build left no ${target.output}`);
  const dir = buildDir(job.platform, job.id);
  const tmp = `${dir}.tmp-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const asset = path.join(tmp, target.name);
  if (target.tar) {
    const stage = path.join(tmp, '.stage');
    fs.mkdirSync(stage);
    fs.copyFileSync(out, path.join(stage, target.tar));
    fs.chmodSync(path.join(stage, target.tar), 0o755);
    await run('tar', ['-czf', asset, '-C', stage, target.tar]);
    fs.rmSync(stage, { recursive: true, force: true });
  } else {
    fs.copyFileSync(out, asset);
  }
  const manifest = {
    platform: job.platform,
    id: job.id,
    commit: job.commit,
    dirty: job.dirty,
    builtAt: job.commitTime,
    date: new Date(job.commitTime * 1000).toISOString().slice(0, 10),
    name: target.name,
    size: fs.statSync(asset).size,
    sha256: await sha256(asset),
  };
  fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify(manifest));
  // The asset and its manifest are in place together or not at all.
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(tmp, dir);
}

/**
 * Starts building `platform` from HEAD of the checkout. Returns the job's view. A build already
 * running for that platform is returned as it is. Throws `Error` with a `code` ('unknown_platform',
 * 'no_checkout') when it cannot start.
 */
export async function startClientBuild(platform, { root } = {}) {
  const target = targetOf(platform);
  if (!target) throw Object.assign(new Error(`cannot build ${platform} here`), { code: 'unknown_platform' });
  const running = jobs().get(platform);
  if (running && running.status === 'building') return jobView(running);
  root ??= await conf.gitRoot();
  if (!root) throw Object.assign(new Error('the service does not run from a checkout'), { code: 'no_checkout' });

  const commit = await git(root, ['rev-parse', '--short=7', 'HEAD']);
  const commitTime = Number(await git(root, ['log', '-1', '--format=%ct']));
  const dirty = (await git(root, ['status', '--porcelain', '--untracked-files=no'])) !== '';
  const id = dirty ? `${commit}-dirty` : commit;
  const logDir = path.join(clientBuildsDir(), platform);
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, 'build.log');
  const fd = fs.openSync(logFile, 'w');

  const job = { platform, root, commit, commitTime, dirty, id, logFile, status: 'building', startedAt: Math.floor(Date.now() / 1000) };
  jobs().set(platform, job);
  const finish = (status, error) => {
    job.status = status;
    job.error = error ?? null;
    job.endedAt = Math.floor(Date.now() / 1000);
  };
  const child = spawn(process.env.SHELL || '/bin/sh', ['-l', '-c', target.command], {
    cwd: path.join(root, target.cwd || ''),
    stdio: ['ignore', fd, fd],
  });
  fs.closeSync(fd);
  child.on('error', (e) => finish('failed', e.message));
  child.on('close', (code) => {
    if (job.status !== 'building') return;
    if (code !== 0) return finish('failed', `the build exited with ${code}`);
    publish(job, target).then(() => finish('done'), (e) => finish('failed', e.message));
  });
  return jobView(job);
}

/** Forget the jobs (tests). */
export function resetClientBuilds() {
  delete globalThis[REG];
}
