#!/usr/bin/env node
// A simulated fleet on this machine, to try and test the multi-machine features (V1 to V3) without
// a second computer or a Kubernetes cluster. Every instance is a real `node build` of this checkout
// with data dirs of its own under the sim root; none touches your real ~/.claude.
//
//   mise run sim-up      [--no-build] [--host <ip>] [--root <dir>]
//   mise run sim-status
//   mise run sim-check   (scripts/sim/check.mjs: the automated scenarios)
//   mise run sim-down    [--clean]
//
// What runs (ports from 4301; see sim/state.json under the root):
//   hub      4301  the hub extension, multiMachineDrive + cheWorkspaces + accessControl, auth "login"
//                  (password printed), the Che controller pointed at the fake Kubernetes API
//   laptop   4302  the node extension through the tunnel, allow: launch (terminal, commands, bypass stay off)
//   server   4303  the node extension in direct mode (auth "tokens": the hub calls it with its own token)
//   kube     4310  scripts/sim/fake-kube.mjs: DevWorkspaces run as local processes
//
// Sessions: each machine has fictional transcripts (scripts/sim/data.mjs). Launching a REAL
// session needs Claude credentials in the environment (CLAUDE_CODE_OAUTH_TOKEN from
// `claude setup-token`, or ANTHROPIC_API_KEY): they are passed to every instance. Without them
// everything works up to the launch, which the agent then refuses.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeMachineData } from './data.mjs';
import { runJoin } from '../../extensions/node/lib/enroll.js';

const REPO = path.resolve(import.meta.dirname, '..', '..');
const argv = process.argv.slice(2);
const cmd = argv[0] || 'up';
const opt = (name, def) => { const i = argv.indexOf('--' + name); return i > -1 ? argv[i + 1] : def; };
const flag = (name) => argv.includes('--' + name);
const ROOT = path.resolve(opt('root', process.env.HOOKED_SIM_DIR || path.join(os.tmpdir(), 'hooked-sim')));
const STATE = path.join(ROOT, 'state.json');
const LAN_HOST = opt('host', '127.0.0.1');
// Its own build output: a hooked already running from build/ on this checkout keeps its files.
const BUILD = process.env.HOOKED_SIM_BUILD || 'build-sim';

// Feature flags and extensions switched on before the first start.
const MACHINES = {
  hub: { port: 4301, flags: ['multiMachineDrive', 'cheWorkspaces', 'accessControl'], extensions: ['hub'] },
  laptop: { port: 4302, flags: ['multiMachineDrive', 'accessControl'], extensions: ['node'] },
  server: { port: 4303, flags: ['multiMachineDrive', 'accessControl'], extensions: ['node'] },
};
const KUBE_PORT = 4310;
const KUBE_TOKEN = 'sim-kube-token';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (m) => console.log(`[sim] ${m}`);
const readState = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (_) { return null; } };
const writeState = (s) => fs.writeFileSync(STATE, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });

const dirsOf = (m) => {
  const base = path.join(ROOT, m);
  return { base, data: path.join(base, 'data'), claude: path.join(base, 'claude'), projects: path.join(base, 'claude', 'projects'), code: path.join(base, 'code') };
};

function envOf(m) {
  const d = dirsOf(m);
  const port = String(MACHINES[m].port);
  const env = {
    ...process.env,
    PORT: port, HOOKED_PORT: port, HOST: m === 'hub' ? LAN_HOST : '127.0.0.1', BODY_SIZE_LIMIT: '21M',
    HOOKED_MODE: 'prod',
    HOOKED_DATA_DIR: d.data,
    HOOKED_PROJECTS_DIR: d.projects,
    CLAUDE_CONFIG_DIR: d.claude,
    HOOKED_CLAUDE_JSON: path.join(d.base, 'claude.json'),
    HOOKED_SEARCH_DB: path.join(d.data, 'search.db'),
    HOOKED_PI_SESSIONS_DIR: path.join(d.base, 'pi-sessions'),
    PI_CODING_AGENT_DIR: path.join(d.base, 'pi-agent'),
    HOOKED_WORKSPACE_DIR: path.join(d.code, 'scratch'),
    HOOKED_USAGE_FETCH: '0',
    HOOKED_NO_RESUME: '1',
    HOOKED_GIT_SYNC_INTERVAL: '999999999',
    HOOKED_PR_REVIEW_INTERVAL: '999999999',
  };
  delete env.HOOKED_TOKEN;
  if (m === 'hub') Object.assign(env, { HOOKED_CHE_KUBE_URL: `http://127.0.0.1:${KUBE_PORT}`, HOOKED_CHE_KUBE_TOKEN: KUBE_TOKEN, HOOKED_CHE_TICK_MS: '3000' });
  return env;
}

function spawnLogged(name, args, env) {
  const logPath = path.join(ROOT, 'logs', `${name}.log`);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const fd = fs.openSync(logPath, 'a');
  const p = spawn(process.execPath, args, { cwd: REPO, env, stdio: ['ignore', fd, fd], detached: true });
  p.unref();
  return { pid: p.pid, log: logPath };
}

async function waitUp(url, ms = 60_000) {
  const until = Date.now() + ms;
  for (;;) {
    try { const r = await fetch(url); if (r.status < 500) return; } catch (_) { /* not yet */ }
    if (Date.now() > until) throw new Error(`${url} did not answer within ${ms / 1000} s`);
    await sleep(500);
  }
}

// A small JSON client; `cookie` and `token` authenticate.
async function api(base, method, p, body, { cookie, token } = {}) {
  const headers = { 'Content-Type': 'application/json', Origin: base };
  if (cookie) headers.Cookie = cookie;
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let data = null;
  try { data = await r.json(); } catch (_) { /* not JSON */ }
  return { status: r.status, data, headers: r.headers };
}

async function login(base, password) {
  const r = await api(base, 'POST', '/api/auth/login', { password });
  if (r.status !== 200) throw new Error(`login on ${base}: ${r.status} ${r.data?.error || ''}`);
  return (r.headers.get('set-cookie') || '').split(';')[0];
}

function ensureBuild() {
  if (flag('no-build') && fs.existsSync(path.join(REPO, BUILD, 'index.js'))) return;
  say(`building this checkout into ${BUILD}/ (--no-build to skip)…`);
  try {
    execFileSync('npm', ['run', 'build'], { cwd: REPO, stdio: 'pipe', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, HOOKED_BUILD_OUT: BUILD } });
  } catch (e) {
    process.stderr.write(String(e.stdout || '') + String(e.stderr || ''));
    throw new Error('the build failed');
  }
}

async function up() {
  if (readState()?.pids) { say(`a fleet is already up (${STATE}): mise run sim-down first`); process.exit(1); }
  ensureBuild();
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { recursive: true });
  const state = { root: ROOT, pids: {}, logs: {}, machines: {}, kube: { url: `http://127.0.0.1:${KUBE_PORT}`, token: KUBE_TOKEN } };

  // Data and settings before the first start: flags on, nothing else.
  for (const [m, cfg] of Object.entries(MACHINES)) {
    const d = dirsOf(m);
    fs.mkdirSync(d.data, { recursive: true });
    const sessions = writeMachineData(m, { codeDir: d.code, projectsDir: d.projects });
    fs.writeFileSync(path.join(d.data, 'settings.json'), JSON.stringify({
      featureFlags: Object.fromEntries(cfg.flags.map((f) => [f, true])),
      extensions: Object.fromEntries(cfg.extensions.map((x) => [x, true])),
    }, null, 2));
    state.machines[m] = { url: `http://127.0.0.1:${cfg.port}`, sessions };
  }
  // The Che controller's configuration: workspaces reach the hub over loopback.
  fs.writeFileSync(path.join(dirsOf('hub').data, 'che.json'), JSON.stringify({ namespace: 'sim', hubUrl: `http://localhost:${MACHINES.hub.port}`, image: 'sim/hooked:local', startMinutes: 5, idleMinutes: 5, deleteAfterHours: 1, maxWorkspaces: 3 }, null, 2));

  const k = spawnLogged('kube', [path.join(REPO, 'scripts', 'sim', 'fake-kube.mjs'), '--port', String(KUBE_PORT), '--root', path.join(ROOT, 'workspaces'), '--token', KUBE_TOKEN, '--app', REPO], { ...process.env, HOOKED_CHE_TICK_MS: '3000', HOOKED_BUILD_DIR: BUILD });
  state.pids.kube = k.pid; state.logs.kube = k.log;
  for (const m of Object.keys(MACHINES)) {
    const p = spawnLogged(m, [BUILD], envOf(m));
    state.pids[m] = p.pid; state.logs[m] = p.log;
  }
  writeState(state);
  await waitUp(`http://127.0.0.1:${KUBE_PORT}/sim/workspaces`);
  for (const m of Object.keys(MACHINES)) { await waitUp(`${state.machines[m].url}/api/settings`); say(`${m} up on ${state.machines[m].url}`); }

  // ── hub: a password, then auth "login" ──
  const hub = state.machines.hub.url;
  const password = 'sim-' + randomBytes(6).toString('hex'); // ggignore: generated at runtime for the local simulation
  let r = await api(hub, 'POST', '/api/auth/password', { password });
  if (r.status !== 200) throw new Error(`hub password: ${r.status} ${r.data?.error}`);
  r = await api(hub, 'POST', '/api/settings', { auth: 'login' });
  if (r.status !== 200) throw new Error(`hub auth: ${r.status} ${r.data?.error}`);
  const cookie = await login(hub, password);
  state.machines.hub.password = password;
  // A read-only device token (for the checks), and a drive one for scripts.
  state.machines.hub.readToken = (await api(hub, 'POST', '/api/auth/tokens', { name: 'sim read', scopes: ['read'] }, { cookie })).data.token;
  state.machines.hub.driveToken = (await api(hub, 'POST', '/api/auth/tokens', { name: 'sim drive', scopes: ['read', 'drive'] }, { cookie })).data.token;

  const code = async (label) => (await api(hub, 'POST', '/api/hub/enroll-codes', { label }, { cookie })).data.code;
  const quiet = { out: () => {}, err: (s) => say(`  ${s}`), pollTimeoutMs: 15000 };

  // ── laptop: the tunnel, allow launch ──
  let rc = await runJoin([hub, '--code', await code('Laptop'), '--name', 'laptop', '--label', 'Laptop', '--allow', 'launch', '--drive', '--local-url', state.machines.laptop.url],
    { ...quiet, env: { ...envOf('laptop') } });
  say(`laptop joined the hub (tunnel): exit ${rc}`);

  // ── server: direct mode, auth "tokens" on it first ──
  const srv = state.machines.server.url;
  const srvToken = (await api(srv, 'POST', '/api/auth/tokens', { name: 'sim owner', scopes: ['read', 'drive'] })).data.token;
  r = await api(srv, 'POST', '/api/settings', { auth: 'tokens' });
  if (r.status !== 200) throw new Error(`server auth: ${r.status} ${r.data?.error}`);
  state.machines.server.token = srvToken;
  rc = await runJoin([hub, '--code', await code('Server'), '--name', 'server', '--label', 'Server', '--direct', srv, '--drive', '--local-url', srv],
    { ...quiet, env: { ...envOf('server'), HOOKED_TOKEN: srvToken } });
  say(`server joined the hub (direct): exit ${rc}`);

  // ── a pairing code for the apps ──
  const pc = (await api(hub, 'POST', '/api/auth/pair-codes', { name: 'sim phone', scopes: ['read', 'drive'] }, { cookie })).data;
  const link = pc.link ? pc.link.replace(/host=[^&]+/, `host=${encodeURIComponent(LAN_HOST === '0.0.0.0' ? lanIp() : LAN_HOST)}`) : null;
  state.machines.hub.pairing = { code: pc.code, link, expiresAt: pc.expiresAt };
  writeState(state);
  summary(state);
}

function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4' && !a.internal) return a.address;
  return '127.0.0.1';
}

function summary(s) {
  const h = s.machines.hub;
  console.log(`
Simulated fleet up (${s.root})
  hub     ${h.url}   password: ${h.password}
          read token:  ${h.readToken}
          drive token: ${h.driveToken}
  laptop  ${s.machines.laptop.url}   (tunnel node, allow: launch)
  server  ${s.machines.server.url}   (direct node, auth tokens: ${s.machines.server.token})
  kube    ${s.kube.url}   (fake DevWorkspace API; workspaces: ${s.kube.url}/sim/workspaces)

Pairing (valid 15 min, single use): code ${h.pairing.code}
  ${h.pairing.link}
  Android emulator: replace the host with 10.0.2.2; a real phone needs --host 0.0.0.0 (hub on the LAN).

Logs: ${path.join(s.root, 'logs')}     Automated scenarios: mise run sim-check     Stop: mise run sim-down
Claude credentials for real launches: ${process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.ANTHROPIC_API_KEY ? 'passed from the environment' : 'none (launches will be refused by the agent: export CLAUDE_CODE_OAUTH_TOKEN, see `claude setup-token`)'}
`);
}

async function status() {
  const s = readState();
  if (!s) { say('no fleet (mise run sim-up)'); return; }
  for (const [name, pid] of Object.entries(s.pids || {})) {
    let alive = true;
    try { process.kill(pid, 0); } catch (_) { alive = false; }
    console.log(`${name.padEnd(8)} pid ${String(pid).padEnd(8)} ${alive ? 'running' : 'DEAD'}   ${s.logs[name]}`);
  }
  try {
    const cookie = await login(s.machines.hub.url, s.machines.hub.password);
    const nodes = (await api(s.machines.hub.url, 'GET', '/api/hub/nodes', undefined, { cookie })).data?.nodes || [];
    for (const n of nodes) console.log(`machine  ${n.id.padEnd(16)} ${n.mode.padEnd(7)} ${n.status}${n.owner ? ' (' + n.owner + ')' : ''}`);
    const ws = await (await fetch(`${s.kube.url}/sim/workspaces`)).json();
    for (const w of ws) console.log(`workspace ${w.name.padEnd(16)} ${w.phase} port ${w.port}`);
  } catch (e) { say(`hub not reachable: ${e.message}`); }
}

async function down() {
  const s = readState();
  if (s?.pids) {
    // The fake API first: it stops the workspaces it runs.
    for (const name of ['kube', ...Object.keys(MACHINES)]) {
      const pid = s.pids[name];
      if (!pid) continue;
      try { process.kill(-pid, 'SIGTERM'); } catch (_) { try { process.kill(pid, 'SIGTERM'); } catch (_) { /* gone */ } }
      if (name === 'kube') await sleep(1000);
    }
    delete s.pids;
    writeState(s);
    say('fleet stopped');
  } else say('no fleet running');
  if (flag('clean')) { fs.rmSync(ROOT, { recursive: true, force: true }); say(`removed ${ROOT}`); }
}

const run = { up, status, down }[cmd];
if (!run) { console.error('usage: fleet.mjs up|status|down [--no-build] [--host <ip>] [--root <dir>] [--clean]'); process.exit(2); }
run().catch((e) => { console.error(`[sim] ${e.message}`); process.exit(1); });
