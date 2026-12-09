/*
 * The machine tools (list_machines, machine_*): drive the sessions of the other machines of the fleet.
 * Shared by the hub and node extensions, which only differ by the routes they call:
 *   - hub:  GET /api/hub/nodes, and /api/hub/cross/<machine>/api/… (server/cross.js), which
 *           forwards to that machine and writes the hub's journal;
 *   - node: /api/node/upstream/nodes and /api/node/upstream/cross/<machine>/api/…, which the node's
 *           hooked forwards to its hub with the node's token (server/upstream.js). The token stays
 *           in that server, never in a session's environment.
 * An extension may not import another's files: this file is copied in both, byte for byte
 * (extensions/hub/test/machineTools.test.mjs checks it).
 *
 * Served only while this instance's multiMachineDrive flag is on (`driveFlagOn`, read from
 * settings.json when the MCP server or the pi package loads); the routes refuse anyway while it is
 * off. Each call sends `X-Hooked-Caller-Key` (the session's launch key): the local hooked turns it
 * into the caller's session id for the hub's journal and never forwards the key itself.
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Is multiMachineDrive on for the hooked this process belongs to? Same data dir rule as
// server/config.js (HOOKED_DATA_DIR, else ~/.claude/hooked); off when settings.json is missing.
function driveFlagOn({ env = process.env, readFile = (p) => fs.readFileSync(p, 'utf8') } = {}) {
  const dir = env.HOOKED_DATA_DIR || path.join(os.homedir(), '.claude', 'hooked');
  try {
    const s = JSON.parse(readFile(path.join(dir, 'settings.json')));
    return !!s && !!s.featureFlags && s.featureFlags.multiMachineDrive === true;
  } catch (_) {
    return false;
  }
}

const MODES = ['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions', 'dontAsk'];
const TEXT_MAX = 4000;
const clip = (s, n = TEXT_MAX) => (typeof s === 'string' && s.length > n ? s.slice(0, n) + '…' : s);
const enc = encodeURIComponent;

const MACHINE = { type: 'string', description: 'machine id (see list_machines)' };
const SESSION = { type: 'string', description: 'session id on that machine (see machine_list_sessions)' };

// A machine's session as a short summary (machine_list_sessions' rows).
function sessionRow(s) {
  return {
    id: s.id, title: s.title || null, project: s.project || null, state: s.state || null,
    live: !!s.live, model: s.model || null, provider: s.provider || null, lastActivity: s.lastActivity || null,
    hasQuestion: !!s.hasQuestion, hasPlan: !!s.hasPlan, lastReply: clip(s.lastReply, 240) || null,
  };
}

const questionTexts = (q) => (q && Array.isArray(q.questions) ? q.questions.map((x) => x.question || x.header).filter(Boolean) : null);

// GET /api/session's detail, compact: what an agent needs to follow the session, not the transcript.
function sessionSummary(d, machine, lastMessages = 0) {
  const msgs = Array.isArray(d.messages) ? d.messages : [];
  const lastAssistant = [...msgs].reverse().find((m) => m && m.role === 'assistant' && m.text);
  const q = d.pendingQuestion;
  const out = {
    machine, id: d.id, title: d.title || null, project: d.project || null, state: d.state || null,
    live: !!d.live, model: d.model || null, provider: d.provider || null, permissionMode: d.permissionMode || null,
    lastActivity: d.lastActivity || null, cost: d.cost ?? null,
    pendingQuestion: q ? { kind: q.kind || 'question', toolName: q.toolName || null, questions: questionTexts(q) } : null,
    pendingPlan: d.pendingPlan ? clip(d.pendingPlan.plan) : null,
    lastAssistantMessage: lastAssistant ? clip(lastAssistant.text) : null,
    link: d.link || null,
  };
  const n = Math.max(0, Math.min(20, Number(lastMessages) || 0));
  if (n) out.lastMessages = msgs.slice(-n).map((m) => ({ role: m.role, ts: m.ts || null, text: clip(m.text || '') }));
  return out;
}

/**
 * The tools, calling `base` + '/nodes' and `base` + '/cross/<machine>/api/…' on the local hooked.
 * `request(method, path, body, headers)` is the tools' `h.httpRequest` (the tests pass a fake).
 */
function machineTools(base, { request, env = process.env } = {}) {
  const headers = () => (env.HOOKED_LAUNCH_KEY ? { 'x-hooked-caller-key': env.HOOKED_LAUNCH_KEY } : {});
  const call = (method, p, body) => request(method, p, body, headers());
  const on = (machine, apiPath) => `${base}/cross/${enc(String(machine || ''))}${apiPath}`;
  const need = (a, ...keys) => {
    const missing = keys.filter((k) => typeof a[k] !== 'string' || !a[k]);
    return missing.length ? Promise.resolve({ error: `missing ${missing.join(', ')}` }) : null;
  };

  return [
    {
      name: 'list_machines',
      description:
        'Lists the machines of the hooked fleet: other computers running hooked, connected to the same hub. ' +
        'Use a machine id with the machine_* tools to list, start, follow, answer, interrupt or stop sessions over there. ' +
        'Sessions of the machine you run on are reached with the usual tools (list_sessions, start_session…).',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run: async () => {
        const r = await call('GET', `${base}/nodes`);
        if (!r.ok) return r;
        const list = (r.data && r.data.nodes) || [];
        return { ok: true, data: { machines: list.map((n) => ({ id: n.id, label: n.label, status: n.status, version: n.version || null })) } };
      },
    },
    {
      name: 'machine_list_sessions',
      description:
        "Lists the sessions of another machine of the fleet (see list_machines), most recent first: id, title, project, state " +
        '(working / waiting / attention / idle / ended), whether a question or plan waits for an answer.',
      inputSchema: {
        type: 'object',
        properties: { machine: MACHINE, limit: { type: 'number', description: 'at most this many sessions (default 20, max 100)' } },
        required: ['machine'],
        additionalProperties: false,
      },
      run: async (a) => {
        const miss = need(a, 'machine');
        if (miss) return miss;
        const r = await call('GET', on(a.machine, '/api/sessions'));
        if (!r.ok) return r;
        const limit = Math.max(1, Math.min(100, Number(a.limit) || 20));
        const list = ((r.data && r.data.sessions) || []).slice(0, limit).map(sessionRow);
        return { ok: true, data: { machine: a.machine, sessions: list } };
      },
    },
    {
      name: 'machine_get_session',
      description:
        'State of a session on another machine of the fleet: status, model, the pending question or plan if any, ' +
        'and its last assistant message. `lastMessages` adds that many recent messages of the conversation.',
      inputSchema: {
        type: 'object',
        properties: { machine: MACHINE, session: SESSION, lastMessages: { type: 'number', description: 'also return the last N messages (max 20)' } },
        required: ['machine', 'session'],
        additionalProperties: false,
      },
      run: async (a) => {
        const miss = need(a, 'machine', 'session');
        if (miss) return miss;
        const r = await call('GET', on(a.machine, '/api/session?id=' + enc(a.session)));
        if (!r.ok) return r;
        return { ok: true, data: sessionSummary(r.data || {}, a.machine, a.lastMessages) };
      },
    },
    {
      name: 'machine_start_session',
      description:
        'Starts a new hooked session on another machine of the fleet, in a directory of that machine. ' +
        '`cwd` is a path over there; `project` instead matches a project name of its sessions (or is a path). ' +
        'The machine must allow launches from the hub (its hub.json `allow.launch`), and remote driving must be on ' +
        '(multiMachineDrive on the hub and on that machine). The answer carries `sessionId`: follow it with machine_get_session.',
      inputSchema: {
        type: 'object',
        properties: {
          machine: MACHINE,
          cwd: { type: 'string', description: 'working directory on that machine' },
          project: { type: 'string', description: 'project name (as machine_list_sessions shows it) or path, when cwd is not given' },
          prompt: { type: 'string', description: 'first message of the session' },
          model: { type: 'string', description: 'optional model, validated by that machine' },
          mode: { type: 'string', enum: MODES, description: 'optional permission mode (bypassPermissions needs the machine to allow it)' },
          provider: { type: 'string', description: 'optional agent provider id on that machine (claude, pi…)' },
        },
        required: ['machine', 'prompt'],
        additionalProperties: false,
      },
      run: async (a) => {
        const miss = need(a, 'machine', 'prompt');
        if (miss) return miss;
        let cwd = a.cwd || '';
        if (!cwd && a.project) {
          if (/^[/~]/.test(a.project)) cwd = a.project;
          else {
            const r = await call('GET', on(a.machine, '/api/sessions'));
            if (!r.ok) return r;
            const want = String(a.project).toLowerCase();
            const hit = ((r.data && r.data.sessions) || []).find((s) => String(s.projectName || '').toLowerCase() === want && s.project);
            if (!hit) return { error: `no project named "${a.project}" among the sessions of ${a.machine}: give cwd` };
            cwd = hit.project;
          }
        }
        if (!cwd) return { error: 'cwd or project is required' };
        const body = { cwd, prompt: a.prompt };
        if (a.model) body.model = a.model;
        if (a.mode) body.permissionMode = a.mode;
        if (a.provider) body.provider = a.provider;
        const r = await call('POST', on(a.machine, '/api/launch'), body);
        if (!r.ok) return r;
        return { ok: true, data: { machine: a.machine, ...(r.data && typeof r.data === 'object' ? r.data : { result: r.data }) } };
      },
    },
    {
      name: 'machine_reply',
      description:
        'Sends a message to a live session on another machine of the fleet, as if typed. When a question waits ' +
        'for an answer, the text answers it. Needs multiMachineDrive on the hub and on that machine.',
      inputSchema: {
        type: 'object',
        properties: { machine: MACHINE, session: SESSION, text: { type: 'string', description: 'message to send' } },
        required: ['machine', 'session', 'text'],
        additionalProperties: false,
      },
      run: (a) => need(a, 'machine', 'session', 'text') || call('POST', on(a.machine, '/api/reply'), { id: a.session, text: a.text }),
    },
    {
      name: 'machine_interrupt',
      description: 'Interrupts a session at work on another machine of the fleet (like Escape). Needs multiMachineDrive on the hub and on that machine.',
      inputSchema: { type: 'object', properties: { machine: MACHINE, session: SESSION }, required: ['machine', 'session'], additionalProperties: false },
      run: (a) => need(a, 'machine', 'session') || call('POST', on(a.machine, '/api/interrupt'), { id: a.session }),
    },
    {
      name: 'machine_stop',
      description: 'Stops a session on another machine of the fleet. Irreversible: its process ends. Needs multiMachineDrive on the hub and on that machine.',
      inputSchema: { type: 'object', properties: { machine: MACHINE, session: SESSION }, required: ['machine', 'session'], additionalProperties: false },
      run: (a) => need(a, 'machine', 'session') || call('POST', on(a.machine, '/api/kill'), { id: a.session }),
    },
  ];
}

// The settings of the hooked this process belongs to (settings.json), {} when unreadable.
function readHookedSettings({ env = process.env, readFile = (p) => fs.readFileSync(p, 'utf8') } = {}) {
  const dir = env.HOOKED_DATA_DIR || path.join(os.homedir(), '.claude', 'hooked');
  try { return JSON.parse(readFile(path.join(dir, 'settings.json'))) || {}; } catch (_) { return {}; }
}

module.exports = { machineTools, driveFlagOn, readHookedSettings, sessionSummary };
