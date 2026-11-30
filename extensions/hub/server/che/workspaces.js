/*
 * The Che controller: a session in a fresh Eclipse Che workspace, attached to this hub as an
 * ephemeral machine.
 *
 *   create(request)   validate → enrolment code bound to node `che-<id>` → DevWorkspace (clone of
 *                     the repo, hooked's image, HOOKED_HUB_URL + the code) → record 'starting'
 *   tick()            the loop (every TICK_MS and on every machine change):
 *                       starting → the node came online: POST /api/launch on it → 'running'
 *                                  not online after startMinutes, or the DevWorkspace failed → 'failed'
 *                       running  → no activity for idleMinutes → stop the DevWorkspace (onIdle
 *                                  'stop': the volume keeps the transcripts) or delete it
 *                       stopped  → started again from Che → 'running'; past deleteAfterHours → deleted
 *                     plus a garbage collector: a DevWorkspace of this hub without a record is
 *                     deleted (the hub crashed mid-create), a record whose DevWorkspace is gone is
 *                     dropped with its machine.
 *   remove(id)        delete the DevWorkspace, revoke the machine, cancel its code, drop the record
 *
 * Records live in che-workspaces.json (HOOKED_DIR, 0600). The prompt is kept only until the
 * session is launched. Every outside dependency (Kubernetes, the hub's node registry, enrolment
 * codes, the clock) is injected, so the tests drive the whole loop with fakes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { validateRequest, buildDevWorkspace, workspacePhase, selectorFor, defaultLabel, API_VERSION, LABEL_WORKSPACE } from '../../lib/devworkspace.js';

// HOOKED_CHE_TICK_MS: a faster loop for scripts/sim (never below a second).
const TICK_MS = Math.max(1000, Number(process.env.HOOKED_CHE_TICK_MS) || 30_000);
const BUSY_STATES = new Set(['working', 'background']);
const DW_GROUP = API_VERSION; // workspace.devfile.io/v1alpha2

const dwPath = (ns, name = '') => `/apis/${DW_GROUP}/namespaces/${encodeURIComponent(ns)}/devworkspaces${name ? '/' + encodeURIComponent(name) : ''}`;

/**
 * deps:
 *   file                     the records' file
 *   config()                 → the effective config (config.js loadConfig)
 *   kube(method, path, body?, opts?) → { status, data }   (kube.js kubeRequest, bound)
 *   nodes: { addNode?, revokeNode, listNodes, transportFor, onNodesChange }   (hub nodes.js)
 *   codes: { createCode, cancelCode }                                         (hub enroll.js)
 *   now()                    ms
 *   log(msg)
 */
function createController(deps) {
  const { file, config, kube, nodes, codes } = deps;
  const now = deps.now || Date.now;
  const log = deps.log || ((m) => console.warn(`[hooked] che: ${m}`));
  const S = { timer: null, unsubscribe: null, busy: false, again: false, listeners: new Set() };

  // ─── records ──────────────────────────────────────────────────────────────────────────────

  function load() {
    try { const a = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(a) ? a.filter((w) => w && typeof w.id === 'string') : []; } catch (_) { return []; }
  }
  function save(list) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
    for (const fn of S.listeners) { try { fn(); } catch (_) { /* a listener's problem */ } }
  }
  function update(id, patch) {
    const list = load();
    const i = list.findIndex((w) => w.id === id);
    if (i === -1) return null;
    list[i] = { ...list[i], ...patch };
    for (const [k, v] of Object.entries(patch)) if (v === undefined) delete list[i][k];
    save(list);
    return list[i];
  }
  const drop = (id) => save(load().filter((w) => w.id !== id));

  // What the API shows: never the prompt or the code id.
  function publicRecord(w) {
    const { prompt: _p, codeId: _c, ...rest } = w;
    const node = nodes.listNodes().find((n) => n.id === w.nodeId);
    return { ...rest, nodeStatus: node ? node.status : 'gone' };
  }
  const list = () => load().map(publicRecord);

  // ─── create ───────────────────────────────────────────────────────────────────────────────

  async function create(raw) {
    const req = validateRequest(raw);
    if (req.error) return { status: 400, error: req.error };
    const cfg = config();
    if (cfg.problem) return { status: 409, error: cfg.problem };
    const current = load().filter((w) => w.phase !== 'failed');
    if (current.length >= cfg.maxWorkspaces) return { status: 429, error: `${current.length} workspaces already (maxWorkspaces ${cfg.maxWorkspaces}): remove one first` };

    const id = randomBytes(4).toString('hex');
    const nodeId = `che-${id}`;
    const name = `hooked-${id}`;
    const label = req.value.label || `Che · ${defaultLabel(req.value)}`;
    let code;
    try {
      code = codes.createCode({ label, nodeId, owner: 'che', ttlMs: cfg.startMinutes * 60_000 });
    } catch (e) { return { status: 429, error: e.message || String(e) }; }

    const rec = {
      id, name, nodeId, label, namespace: cfg.namespace,
      repo: req.value.repo, project: req.value.project,
      ...(req.value.branch ? { branch: req.value.branch } : {}),
      ...(req.value.devfile ? { devfile: req.value.devfile } : {}),
      prompt: req.value.prompt,
      ...(req.value.model ? { model: req.value.model } : {}),
      ...(req.value.provider ? { provider: req.value.provider } : {}),
      ...(req.value.mode ? { mode: req.value.mode } : {}),
      codeId: code.id, phase: 'starting', message: 'creating the workspace', createdAt: now(),
    };
    // The record first: if the hub dies between the two, the garbage collector finds the
    // DevWorkspace's record and the loop times it out, instead of an orphan.
    save([...load(), rec]);
    const manifest = buildDevWorkspace({ ...rec, code: code.code }, cfg);
    let r;
    try { r = await kube('POST', dwPath(cfg.namespace), manifest); } catch (e) { r = { status: 0, data: { message: e.message || String(e) } }; }
    if (r.status < 200 || r.status >= 300) {
      codes.cancelCode(code.id);
      drop(id);
      const why = (r.data && r.data.message) || `HTTP ${r.status}`;
      return { status: r.status === 403 ? 403 : 502, error: `creating the DevWorkspace failed: ${why}` };
    }
    update(id, { message: 'waiting for the workspace to start and join the hub' });
    poke();
    return { status: 200, workspace: publicRecord(load().find((w) => w.id === id) || rec) };
  }

  // ─── remove ───────────────────────────────────────────────────────────────────────────────

  async function deleteDevWorkspace(w) {
    try {
      const r = await kube('DELETE', dwPath(w.namespace, w.name));
      return r.status < 300 || r.status === 404;
    } catch (e) {
      log(`deleting ${w.name}: ${e.message || e}`);
      return false;
    }
  }

  async function remove(id, { reason = 'removed' } = {}) {
    const w = load().find((x) => x.id === id);
    if (!w) return false;
    const gone = await deleteDevWorkspace(w);
    if (w.codeId) codes.cancelCode(w.codeId);
    try { nodes.revokeNode(w.nodeId); } catch (_) { /* already gone */ }
    if (gone) drop(id);
    else update(id, { phase: 'failed', message: `${reason}, but the DevWorkspace could not be deleted: retried by the garbage collector` });
    return true;
  }

  async function stop(w) {
    let r;
    try {
      r = await kube('PATCH', dwPath(w.namespace, w.name), [{ op: 'replace', path: '/spec/started', value: false }], { contentType: 'application/json-patch+json' });
    } catch (e) { r = { status: 0, data: { message: e.message || String(e) } }; }
    if (r.status >= 200 && r.status < 300) {
      update(w.id, { phase: 'stopped', stoppedAt: now(), message: 'stopped after inactivity: its volume keeps the session' });
      return true;
    }
    log(`stopping ${w.name}: ${(r.data && r.data.message) || r.status}`);
    return false;
  }

  // ─── the loop ─────────────────────────────────────────────────────────────────────────────

  async function nodeRequest(nodeId, method, p, body) {
    const t = nodes.transportFor(nodeId);
    if (!t) return { status: 0, data: { error: 'no such machine' } };
    const init = body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
    const res = await t.request(method, p, init);
    let data = null;
    try { data = await res.json(); } catch (_) { /* not JSON */ }
    return { status: res.status, data };
  }

  // The session a previous launch left on the workspace, or null. A workspace is fresh: any session
  // there is the one this controller launched (an answer lost to a timeout, a hub restart mid-launch).
  async function launchedBefore(w) {
    let r;
    try { r = await nodeRequest(w.nodeId, 'GET', '/api/sessions'); } catch (_) { return null; }
    if (r.status !== 200 || !Array.isArray(r.data?.sessions) || !r.data.sessions.length) return null;
    return [...r.data.sessions].sort((a, b) => String(b.lastActivity || '').localeCompare(String(a.lastActivity || '')))[0];
  }

  async function launch(w) {
    // Launched already? Then take that session instead of sending the prompt twice.
    if (w.launchAttempted) {
      const s = await launchedBefore(w);
      if (s) {
        update(w.id, { phase: 'running', message: '', sessionId: s.id, launchedAt: now(), lastActiveAt: now(), prompt: undefined, codeId: undefined });
        return;
      }
    }
    update(w.id, { phase: 'launching', message: 'launching the session', launchAttempted: true });
    // No cwd: the workspace runs it in its clone (HOOKED_WORKSPACE_DIR, lib/devworkspace.js).
    const body = { prompt: w.prompt };
    if (w.model) body.model = w.model;
    if (w.provider) body.provider = w.provider;
    if (w.mode) body.permissionMode = w.mode;
    let r;
    try { r = await nodeRequest(w.nodeId, 'POST', '/api/launch', body); } catch (e) { r = { status: 0, data: { error: e.message || String(e) } }; }
    if (r.status >= 200 && r.status < 300 && r.data && r.data.ok !== false) {
      update(w.id, { phase: 'running', message: '', sessionId: r.data.sessionId || null, launchedAt: now(), lastActiveAt: now(), prompt: undefined, codeId: undefined });
      return;
    }
    const why = (r.data && (r.data.error || r.data.message)) || `HTTP ${r.status}`;
    // A refusal is final (allow, flag, bad body); a transient error is retried by the next tick.
    if (r.status === 400 || r.status === 403 || r.status === 404) update(w.id, { phase: 'failed', message: `the workspace refused the launch: ${why}` });
    else update(w.id, { phase: 'starting', message: `launch failed (${why}), retrying` });
  }

  // The latest activity among the node's sessions, or null when it cannot be read.
  async function lastActivity(w) {
    let r;
    try { r = await nodeRequest(w.nodeId, 'GET', '/api/sessions'); } catch (_) { return null; }
    if (r.status !== 200 || !r.data) return null;
    let latest = 0;
    for (const s of r.data.sessions || []) {
      if (BUSY_STATES.has(s.state)) return now();
      const t = Date.parse(s.lastActivity || '') || 0;
      if (t > latest) latest = t;
    }
    return latest;
  }

  async function readDevWorkspace(w) {
    try { return await kube('GET', dwPath(w.namespace, w.name)); } catch (_) { return null; }
  }

  async function step(w, cfg, online) {
    const t = now();
    if (w.phase === 'starting' || w.phase === 'launching') {
      if (online) return launch(w);
      if (t - w.createdAt > cfg.startMinutes * 60_000) {
        await deleteDevWorkspace(w);
        if (w.codeId) codes.cancelCode(w.codeId);
        try { nodes.revokeNode(w.nodeId); } catch (_) { /* never joined */ }
        update(w.id, { phase: 'failed', message: `did not join the hub within ${cfg.startMinutes} minutes`, codeId: undefined, prompt: undefined });
        return;
      }
      const dw = await readDevWorkspace(w);
      if (dw && dw.status === 200) {
        const ph = workspacePhase(dw.data);
        if (ph.phase === 'failed') {
          await deleteDevWorkspace(w);
          if (w.codeId) codes.cancelCode(w.codeId);
          try { nodes.revokeNode(w.nodeId); } catch (_) { /* never joined */ }
          update(w.id, { phase: 'failed', message: ph.message, codeId: undefined, prompt: undefined });
        } else if (ph.message && ph.message !== w.message) update(w.id, { message: ph.message });
      }
      return;
    }
    if (w.phase === 'running') {
      if (online) {
        const at = await lastActivity(w);
        const last = Math.max(at || 0, w.lastActiveAt || 0, w.launchedAt || 0);
        if (at && at > (w.lastActiveAt || 0)) update(w.id, { lastActiveAt: at });
        if (t - last > cfg.idleMinutes * 60_000) {
          if (cfg.onIdle === 'delete') await remove(w.id, { reason: 'idle' });
          else await stop(w);
        }
        return;
      }
      // Offline: stopped from the Che dashboard, or restarting.
      const dw = await readDevWorkspace(w);
      if (dw && dw.status === 200 && ['stopped', 'failed'].includes(workspacePhase(dw.data).phase)) {
        update(w.id, { phase: 'stopped', stoppedAt: t, message: 'stopped outside hooked' });
      }
      return;
    }
    if (w.phase === 'stopped') {
      if (online) { update(w.id, { phase: 'running', lastActiveAt: t, message: '' }); return; }
      if (cfg.deleteAfterHours > 0 && t - (w.stoppedAt || w.createdAt) > cfg.deleteAfterHours * 3_600_000) await remove(w.id, { reason: 'expired' });
    }
  }

  // DevWorkspaces of this hub without a record, and records without a DevWorkspace.
  async function collect(cfg) {
    let r;
    try { r = await kube('GET', `${dwPath(cfg.namespace)}?labelSelector=${encodeURIComponent(selectorFor(cfg.hubId))}`); } catch (_) { return; }
    if (!r || r.status !== 200 || !r.data) return;
    const items = Array.isArray(r.data.items) ? r.data.items : [];
    const records = load();
    const known = new Set(records.map((w) => w.name));
    for (const dw of items) {
      const name = dw?.metadata?.name;
      if (!name || known.has(name)) continue;
      log(`deleting orphan DevWorkspace ${name}`);
      try { await kube('DELETE', dwPath(cfg.namespace, name)); } catch (_) { /* next round */ }
    }
    const present = new Set(items.map((dw) => dw?.metadata?.name));
    for (const w of records) {
      // A failed record stays until the user dismisses it: it says why.
      if (w.namespace !== cfg.namespace || present.has(w.name) || w.phase === 'failed') continue;
      // Just created: the list may predate it.
      if (now() - w.createdAt < 60_000) continue;
      if (w.codeId) codes.cancelCode(w.codeId);
      try { nodes.revokeNode(w.nodeId); } catch (_) { /* gone */ }
      log(`${w.name} disappeared: dropping its record and machine`);
      drop(w.id);
    }
    // A machine the controller made that no record claims (records lost): revoke it.
    const claimed = new Set(load().map((w) => w.nodeId));
    for (const n of nodes.listNodes()) {
      if (n.owner === 'che' && !claimed.has(n.id)) { try { nodes.revokeNode(n.id); } catch (_) { /* gone */ } }
    }
  }

  async function tick() {
    if (S.busy) { S.again = true; return; }
    S.busy = true;
    try {
      const cfg = config();
      if (cfg.problem) return;
      const online = new Set(nodes.listNodes().filter((n) => n.status === 'online').map((n) => n.id));
      for (const w of load()) {
        try { await step(w, cfg, online.has(w.nodeId)); } catch (e) { log(`${w.name}: ${e.message || e}`); }
      }
      await collect(cfg);
    } finally {
      S.busy = false;
      if (S.again) { S.again = false; setTimeout(() => tick(), 0); }
    }
  }

  function poke() { setTimeout(() => { tick().catch((e) => log(e.message || String(e))); }, 0); }

  function start() {
    if (S.timer) return;
    S.timer = setInterval(() => { tick().catch((e) => log(e.message || String(e))); }, TICK_MS);
    S.timer.unref?.();
    S.unsubscribe = nodes.onNodesChange(() => poke());
    poke();
  }

  function stopLoop() {
    clearInterval(S.timer);
    S.timer = null;
    S.unsubscribe?.();
    S.unsubscribe = null;
  }

  const onChange = (fn) => { S.listeners.add(fn); return () => S.listeners.delete(fn); };

  return { create, remove, list, tick, start, stop: stopLoop, onChange, _load: load };
}

export { createController, dwPath, TICK_MS, LABEL_WORKSPACE };
