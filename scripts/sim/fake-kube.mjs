#!/usr/bin/env node
// A fake Kubernetes API for the Che controller (the hub extension), for scripts/sim: just the
// DevWorkspace routes the controller calls, and a "DevWorkspace Operator" that runs each workspace
// as a local process instead of a pod.
//
//   node scripts/sim/fake-kube.mjs --port 4310 --root <dir> --token <bearer> --app <checkout>
//
// A created DevWorkspace gets a folder <root>/<name>/projects standing for its /projects volume:
// every env value starting with /projects is rewritten to it (HOME, HOOKED_WORKSPACE_DIR). The repo
// is cloned there (an empty git repo when the clone fails: offline, private repo). Then the REAL
// container entrypoint (deploy/container/entrypoint.sh, HOOKED_APP_DIR=<checkout>) runs on a free
// port: install.cjs, hub-join with the one-time code, `node build`. Phase Starting → Running once
// it answers, Failed if it exits; `spec.started: false` stops it (Stopped), `true` starts it again
// (hub.json is on its volume: no second join), DELETE kills it and removes its folder.
//
// Extra, for scenario tests: GET /sim/workspaces lists the processes (name, pid, port, phase).
import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

const arg = (name, def) => { const i = process.argv.indexOf('--' + name); return i > -1 ? process.argv[i + 1] : def; };
const PORT = Number(arg('port', '4310'));
const ROOT = path.resolve(arg('root', path.join(process.cwd(), 'sim-workspaces')));
const TOKEN = arg('token', 'sim');
const APP = path.resolve(arg('app', process.cwd()));
const PASS_ENV = ['PATH', 'LANG', 'TERM', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'HOOKED_CHE_TICK_MS', 'HOOKED_BUILD_DIR'];

fs.mkdirSync(ROOT, { recursive: true });
const dws = new Map(); // name → { obj, proc, port, dir }

const send = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const status = (code, message) => ({ kind: 'Status', apiVersion: 'v1', status: 'Failure', code, message });
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const log = (m) => console.log(`[fake-kube] ${new Date().toISOString().slice(11, 19)} ${m}`);

function setPhase(d, phase, message = '') {
  d.obj.status = { phase, message, mainUrl: d.port ? `http://127.0.0.1:${d.port}` : undefined };
  log(`${d.obj.metadata.name}: ${phase}${message ? ' — ' + message : ''}`);
}

function cloneProjects(d) {
  const projects = path.join(d.dir, 'projects');
  fs.mkdirSync(projects, { recursive: true });
  for (const p of d.obj.spec.template.projects || []) {
    const dest = path.join(projects, p.name);
    if (fs.existsSync(dest)) continue;
    const origin = p.git?.remotes?.origin;
    const rev = p.git?.checkoutFrom?.revision;
    try {
      execFileSync('git', ['clone', '-q', '--depth', '20', ...(rev ? ['--branch', rev] : []), origin, dest], { stdio: 'ignore', timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    } catch (_) {
      log(`${d.obj.metadata.name}: could not clone ${origin}, using an empty repo`);
      fs.mkdirSync(dest, { recursive: true });
      fs.writeFileSync(path.join(dest, 'README.md'), `# ${p.name}\n\nStand-in for ${origin} (the simulation could not clone it).\n`);
      const g = (...a) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { cwd: dest, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 'sim', GIT_AUTHOR_EMAIL: 'sim@example.com', GIT_COMMITTER_NAME: 'sim', GIT_COMMITTER_EMAIL: 'sim@example.com' } });
      g('init', '-q', '-b', rev && !/^[0-9a-f]{7,40}$/.test(rev) ? rev : 'main'); g('add', '.'); g('commit', '-q', '-m', 'stand-in');
    }
  }
  return projects;
}

async function start(d) {
  if (d.proc) return;
  const projects = cloneProjects(d);
  d.port = d.port || await freePort();
  const container = d.obj.spec.template.components.find((c) => c.container)?.container || {};
  const env = Object.fromEntries(PASS_ENV.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  for (const { name, value } of container.env || []) env[name] = String(value).replace(/^\/projects(?=\/|$)/, projects);
  Object.assign(env, {
    HOOKED_APP_DIR: APP, PORT: String(d.port), HOOKED_PORT: String(d.port), HOST: '127.0.0.1',
    HOOKED_USAGE_FETCH: '0', HOOKED_NO_RESUME: '1', BODY_SIZE_LIMIT: '21M',
  });
  const logFile = fs.openSync(path.join(d.dir, 'hooked.log'), 'a');
  d.proc = spawn('bash', [path.join(APP, 'deploy', 'container', 'entrypoint.sh')], { env, stdio: ['ignore', logFile, logFile], detached: true });
  d.stopping = false;
  setPhase(d, 'Starting', 'running the entrypoint');
  d.proc.on('exit', (code) => {
    d.proc = null;
    if (d.stopping) setPhase(d, 'Stopped');
    else setPhase(d, 'Failed', `the workspace exited (code ${code}): see ${path.join(d.dir, 'hooked.log')}`);
  });
  const until = Date.now() + 120_000;
  const probe = () => {
    if (!d.proc || d.obj.status.phase !== 'Starting') return;
    const req = http.get({ host: '127.0.0.1', port: d.port, path: '/api/node/info', timeout: 2000 }, (r) => { r.resume(); setPhase(d, 'Running'); });
    req.on('error', () => { if (Date.now() < until) setTimeout(probe, 1000); else setPhase(d, 'Failed', 'did not answer within 2 minutes'); });
    req.on('timeout', () => req.destroy());
  };
  setTimeout(probe, 1500);
}

function stop(d) {
  if (!d.proc) { setPhase(d, 'Stopped'); return; }
  d.stopping = true;
  setPhase(d, 'Stopping');
  try { process.kill(-d.proc.pid, 'SIGTERM'); } catch (_) { /* gone */ }
}

const matches = (obj, selector) => !selector || selector.split(',').every((kv) => { const [k, v] = kv.split('='); return obj.metadata?.labels?.[k] === v; });

const readBody = (req) => new Promise((resolve) => { const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(c).toString() || 'null')); } catch (_) { resolve(null); } }); });

const RE = /^\/apis\/workspace\.devfile\.io\/v1alpha2\/namespaces\/([^/]+)\/devworkspaces(?:\/([^/?]+))?$/;

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/sim/workspaces') return send(res, 200, [...dws.values()].map((d) => ({ name: d.obj.metadata.name, pid: d.proc?.pid || null, port: d.port || null, phase: d.obj.status?.phase, dir: d.dir })));
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, status(401, 'Unauthorized'));
  const m = RE.exec(u.pathname);
  if (!m) return send(res, 404, status(404, `the server could not find the requested resource (${u.pathname})`));
  const [, ns, name] = m;
  const key = (n) => `${ns}/${n}`;
  if (req.method === 'GET' && !name) {
    const items = [...dws.values()].filter((d) => d.obj.metadata.namespace === ns && matches(d.obj, u.searchParams.get('labelSelector'))).map((d) => d.obj);
    return send(res, 200, { kind: 'DevWorkspaceList', apiVersion: 'workspace.devfile.io/v1alpha2', items });
  }
  if (req.method === 'POST' && !name) {
    const obj = await readBody(req);
    const n = obj?.metadata?.name;
    if (!n || obj.kind !== 'DevWorkspace') return send(res, 422, status(422, 'not a DevWorkspace'));
    if (dws.has(key(n))) return send(res, 409, status(409, `devworkspaces "${n}" already exists`));
    obj.metadata.namespace = ns;
    obj.metadata.creationTimestamp = new Date().toISOString();
    const d = { obj, proc: null, port: 0, dir: path.join(ROOT, n) };
    fs.mkdirSync(d.dir, { recursive: true });
    dws.set(key(n), d);
    setPhase(d, 'Starting');
    if (obj.spec.started !== false) start(d).catch((e) => setPhase(d, 'Failed', e.message));
    return send(res, 201, obj);
  }
  const d = dws.get(key(name));
  if (!d) return send(res, 404, status(404, `devworkspaces "${name}" not found`));
  if (req.method === 'GET') return send(res, 200, d.obj);
  if (req.method === 'PATCH') {
    const ops = await readBody(req);
    for (const op of Array.isArray(ops) ? ops : []) {
      if (op.path === '/spec/started') {
        d.obj.spec.started = !!op.value;
        if (op.value) start(d).catch((e) => setPhase(d, 'Failed', e.message)); else stop(d);
      }
    }
    return send(res, 200, d.obj);
  }
  if (req.method === 'DELETE') {
    stop(d);
    dws.delete(key(name));
    setTimeout(() => fs.rmSync(d.dir, { recursive: true, force: true }), 3000);
    log(`${name}: deleted`);
    return send(res, 200, { kind: 'Status', status: 'Success' });
  }
  send(res, 405, status(405, 'method not allowed'));
}).listen(PORT, '127.0.0.1', () => log(`listening on http://127.0.0.1:${PORT} (workspaces in ${ROOT})`));

const shutdown = () => {
  for (const d of dws.values()) { d.stopping = true; if (d.proc) try { process.kill(-d.proc.pid, 'SIGTERM'); } catch (_) { /* gone */ } }
  setTimeout(() => process.exit(0), 500);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
