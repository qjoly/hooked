#!/usr/bin/env node
// The automated scenarios over a simulated fleet (scripts/sim/fleet.mjs up): what each version of
// the multi-machine work promises, checked through the hub's API as a client would.
//
//   mise run sim-check            every scenario
//   mise run sim-check -- v1 v3   only those versions
//
// Prints PASS / FAIL / SKIP per check and exits 1 on any FAIL. A real launch is only attempted
// with Claude credentials in the environment (CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY, given
// to the fleet at sim-up); without them the launch checks stop at "the machine accepted it".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(process.env.HOOKED_SIM_DIR || path.join(os.tmpdir(), 'hooked-sim'));
const S = JSON.parse(fs.readFileSync(path.join(ROOT, 'state.json'), 'utf8'));
const HUB = S.machines.hub.url;
const ONLY = process.argv.slice(2).map((x) => x.toLowerCase());
const CREDS = !!(process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.ANTHROPIC_API_KEY);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let section = '';

async function api(method, p, body, { cookie, token, base = HUB } = {}) {
  const headers = { 'Content-Type': 'application/json', Origin: base };
  if (cookie) headers.Cookie = cookie;
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let data = null;
  try { data = await r.json(); } catch (_) { /* not JSON */ }
  return { status: r.status, data, headers: r.headers };
}

async function check(name, fn) {
  const t = Date.now();
  try {
    const r = await fn();
    if (r && r.skip) { results.push({ section, name, state: 'SKIP', note: r.skip }); console.log(`  SKIP  ${name} — ${r.skip}`); return; }
    results.push({ section, name, state: 'PASS' });
    console.log(`  PASS  ${name}${r && r.note ? ' — ' + r.note : ''} (${Date.now() - t} ms)`);
  } catch (e) {
    results.push({ section, name, state: 'FAIL', note: e.message });
    console.log(`  FAIL  ${name} — ${e.message}`);
  }
}
const expect = (cond, msg) => { if (!cond) throw new Error(msg); };
const eventually = async (fn, { ms = 30_000, every = 1000, what = 'condition' } = {}) => {
  const until = Date.now() + ms;
  let last;
  for (;;) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}${last instanceof Error ? ': ' + last.message : ''}`);
    await sleep(every);
  }
};
const want = (v) => !ONLY.length || ONLY.includes(v);

const login = async () => {
  const r = await api('POST', '/api/auth/login', { password: S.machines.hub.password });
  expect(r.status === 200, `login ${r.status}`);
  return (r.headers.get('set-cookie') || '').split(';')[0];
};

const cookie = await login();
const drive = { token: S.machines.hub.driveToken };
const read = { token: S.machines.hub.readToken };
const laptopSession = S.machines.laptop.sessions[0];
const serverSession = S.machines.server.sessions[0];

if (want('v1')) {
  section = 'V1'; console.log('\nV1 — a hub that sees every machine (read-only)');
  await check('the hub refuses an anonymous client', async () => {
    const r = await api('GET', '/api/sessions');
    expect(r.status === 401, `expected 401, got ${r.status}`);
  });
  await check('both machines are online (tunnel and direct)', async () => {
    const nodes = await eventually(async () => {
      const n = (await api('GET', '/api/hub/nodes', undefined, { cookie })).data?.nodes || [];
      return n.find((x) => x.id === 'laptop')?.status === 'online' && n.find((x) => x.id === 'server')?.status === 'online' ? n : null;
    }, { what: 'laptop and server online' });
    const l = nodes.find((x) => x.id === 'laptop'), s = nodes.find((x) => x.id === 'server');
    expect(l.mode === 'tunnel' && s.mode === 'direct', `modes ${l.mode}/${s.mode}`);
    return { note: `laptop ${l.mode}, server ${s.mode}` };
  });
  await check('the merged list carries every machine\'s sessions with their badge', async () => {
    const list = await eventually(async () => {
      const ss = (await api('GET', '/api/sessions', undefined, read)).data?.sessions || [];
      return ss.some((x) => x.id === laptopSession.id) && ss.some((x) => x.id === serverSession.id) ? ss : null;
    }, { what: 'remote sessions in the list' });
    const l = list.find((x) => x.id === laptopSession.id), s = list.find((x) => x.id === serverSession.id);
    expect(l.node === 'laptop' && l.nodeLabel === 'Laptop', `laptop badge ${l.node}/${l.nodeLabel}`);
    expect(s.node === 'server' && s.nodeLabel === 'Server', `server badge ${s.node}/${s.nodeLabel}`);
    const local = list.filter((x) => !x.node).length;
    return { note: `${list.length} sessions, ${local} local` };
  });
  await check('a remote session opens through the hub (tunnel)', async () => {
    const r = await api('GET', '/api/session?id=' + laptopSession.id, undefined, read);
    expect(r.status === 200, `status ${r.status} ${r.data?.error || ''}`);
    expect(JSON.stringify(r.data).includes('sliding window'), 'the transcript did not come through');
  });
  await check('a remote session opens through the hub (direct)', async () => {
    const r = await api('GET', '/api/session?id=' + serverSession.id, undefined, read);
    expect(r.status === 200, `status ${r.status} ${r.data?.error || ''}`);
  });
  await check('a read-only token cannot write', async () => {
    const r = await api('POST', '/api/settings', { speechEnabled: false }, read);
    expect(r.status === 403, `expected 403, got ${r.status}`);
  });
}

if (want('v2')) {
  section = 'V2'; console.log('\nV2 — drive the machines from the hub');
  await check('a machine\'s settings can be read through /n/<machine>', async () => {
    const r = await api('GET', '/n/laptop/api/settings', undefined, drive);
    expect(r.status === 200, `status ${r.status}`);
  });
  await check('a machine\'s configuration cannot be written from the hub', async () => {
    const r = await api('POST', '/n/laptop/api/settings', { speechEnabled: false }, drive);
    expect(r.status === 403, `expected 403, got ${r.status} ${r.data?.error || ''}`);
  });
  await check('credentials routes are never relayed', async () => {
    const r = await api('GET', '/n/laptop/api/auth/tokens', undefined, drive);
    expect(r.status === 403 || r.status === 404, `expected 403/404, got ${r.status}`);
  });
  await check('the terminal stays closed without the machine\'s allow', async () => {
    const r = await api('POST', '/n/laptop/api/terminal', { cwd: '/tmp' }, drive);
    expect(r.status === 403, `expected 403, got ${r.status} ${r.data?.error || ''}`);
  });
  await check('a launch on a machine without allow.launch is refused (server)', async () => {
    const r = await api('POST', '/n/server/api/launch', { prompt: 'hello' }, drive);
    expect(r.status === 403, `expected 403, got ${r.status} ${r.data?.error || ''}`);
  });
  await check('a launch on a machine with allow.launch goes through (laptop)', async () => {
    const r = await api('POST', '/n/laptop/api/launch', { prompt: 'Say hello in one word, then stop.', cwd: laptopSession.cwd }, drive);
    expect(r.status !== 403, `refused by the machine: ${r.data?.error}`);
    if (!CREDS) return { note: `machine accepted (status ${r.status}); no Claude credentials, so the agent itself may fail` };
    expect(r.status === 200 && r.data?.sessionId, `status ${r.status} ${r.data?.error || ''}`);
    return { note: `session ${r.data.sessionId}` };
  });
  await check('agent tools reach a machine through the cross route', async () => {
    const r = await api('GET', '/api/hub/cross/laptop/api/sessions', undefined, drive);
    expect(r.status === 200, `status ${r.status} ${r.data?.error || ''}`);
  });
  await check('the journal lists cross-machine calls', async () => {
    const r = await api('GET', '/api/hub/journal?limit=20', undefined, { cookie });
    expect(r.status === 200 && Array.isArray(r.data?.entries), `status ${r.status}`);
    expect(r.data.entries.some((e) => e.machine === 'laptop'), 'no entry for laptop');
    return { note: `${r.data.entries.length} entries` };
  });
}

if (want('v3')) {
  section = 'V3'; console.log('\nV3 — pairing codes and Eclipse Che workspaces');
  await check('a pairing code is traded once for a working device token', async () => {
    const c = await api('POST', '/api/auth/pair-codes', { name: 'check', scopes: ['read'] }, { cookie });
    expect(c.status === 200 && c.data.code, `create ${c.status}`);
    expect(c.data.link.startsWith('hooked://connect?host=127.0.0.1&port=4301&code='), `link ${c.data.link}`);
    const x = await api('POST', '/api/auth/pair', { code: c.data.code.toLowerCase(), name: 'sim check' });
    expect(x.status === 200 && x.data.token?.startsWith('hkd_'), `exchange ${x.status} ${x.data?.error || ''}`);
    const use = await api('GET', '/api/sessions', undefined, { token: x.data.token });
    expect(use.status === 200, `token use ${use.status}`);
    const again = await api('POST', '/api/auth/pair', { code: c.data.code });
    expect(again.status === 401, `reuse ${again.status}`);
  });
  await check('the Che controller is configured', async () => {
    const r = await api('GET', '/api/hub/che/workspaces', undefined, drive);
    expect(r.status === 200, `status ${r.status} ${r.data?.error || ''}`);
    expect(!r.data.config.problem, `problem: ${r.data.config.problem}`);
    return { note: `namespace ${r.data.config.namespace}, hub id ${r.data.config.hubId}` };
  });
  let ws = null;
  await check('a workspace starts, joins the hub as a machine and gets its session', async () => {
    const r = await api('POST', '/api/hub/che/workspaces', { repo: 'https://github.com/octocat/Hello-World.git', prompt: 'List the files of this repository, then stop.', label: 'sim check' }, drive);
    expect(r.status === 200, `create ${r.status} ${r.data?.error || ''}`);
    ws = r.data.workspace;
    const done = await eventually(async () => {
      const w = ((await api('GET', '/api/hub/che/workspaces', undefined, drive)).data?.workspaces || []).find((x) => x.id === ws.id);
      return w && ['running', 'failed'].includes(w.phase) ? w : null;
    }, { ms: 180_000, every: 2000, what: 'the workspace to run' });
    expect(done.phase === 'running', `phase ${done.phase}: ${done.message}`);
    const node = ((await api('GET', '/api/hub/nodes', undefined, { cookie })).data?.nodes || []).find((n) => n.id === ws.nodeId);
    expect(node?.owner === 'che', `machine ${ws.nodeId}: ${JSON.stringify(node)}`);
    return { note: `${ws.nodeId}, session ${done.sessionId || '(none)'}` };
  });
  await check('the workspace runs as a process of the fake operator', async () => {
    if (!ws) return { skip: 'no workspace' };
    const list = await (await fetch(`${S.kube.url}/sim/workspaces`)).json();
    const p = list.find((x) => x.name === ws.name);
    expect(p?.phase === 'Running' && p.pid, `fake operator: ${JSON.stringify(p)}`);
    return { note: `pid ${p.pid}, port ${p.port}` };
  });
  await check('deleting it deletes the DevWorkspace and revokes the machine', async () => {
    if (!ws) return { skip: 'no workspace' };
    // Like the agent tool che_delete_workspace: a JSON body, no Origin.
    const r = await fetch(`${HUB}/api/hub/che/workspaces?id=${ws.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${S.machines.hub.driveToken}`, 'Content-Type': 'application/json' }, body: '{}' });
    expect(r.status === 200, `delete ${r.status} ${await r.text()}`);
    const list = await (await fetch(`${S.kube.url}/sim/workspaces`)).json();
    expect(!list.some((x) => x.name === ws.name), 'still in the fake operator');
    const nodes = (await api('GET', '/api/hub/nodes', undefined, { cookie })).data?.nodes || [];
    expect(!nodes.some((n) => n.id === ws.nodeId), 'machine not revoked');
  });
  await check('an orphan DevWorkspace of this hub is garbage-collected', async () => {
    const hubId = (await api('GET', '/api/hub/che/config', undefined, { cookie })).data?.config?.hubId;
    const name = 'hooked-orphan' + Date.now().toString(36);
    const body = { apiVersion: 'workspace.devfile.io/v1alpha2', kind: 'DevWorkspace', metadata: { name, labels: { 'app.kubernetes.io/managed-by': 'hooked', 'hooked.dev/hub': hubId } }, spec: { started: false, template: { components: [] } } };
    const r = await fetch(`${S.kube.url}/apis/workspace.devfile.io/v1alpha2/namespaces/sim/devworkspaces`, { method: 'POST', headers: { Authorization: `Bearer ${S.kube.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    expect(r.status === 201, `create ${r.status}`);
    await eventually(async () => !(await (await fetch(`${S.kube.url}/sim/workspaces`)).json()).some((x) => x.name === name), { ms: 20_000, what: 'the collector' });
  });
}

const fails = results.filter((r) => r.state === 'FAIL').length;
const skips = results.filter((r) => r.state === 'SKIP').length;
console.log(`\n${results.length - fails - skips} passed, ${fails} failed, ${skips} skipped`);
process.exit(fails ? 1 : 0);
