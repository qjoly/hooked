#!/usr/bin/env node
'use strict';
/*
 * Fake Agent Client Protocol agent for the `acp` engine tests (server/engines/acp.js). Speaks
 * newline-delimited JSON-RPC 2.0 on stdio, with a fixed scenario per session/prompt:
 *   thought chunk → text chunk → plan → tool_call → session/request_permission (waits for the
 *   client's answer) → tool_call_update with a diff → text chunk → available_commands_update →
 *   prompt result { stopReason: 'end_turn' }.
 * A prompt containing "slow" waits for a session/cancel and then ends with stopReason 'cancelled'.
 * A prompt containing "hang" never answers and ignores session/cancel: it only ends when the
 * client kills it (the stall watchdog's last resort).
 * Other scenarios, by prompt: "question" (a Vibe-shaped elicitation/create form), "fail" (a tool
 * call that fails), "done" (a reply ending in LOOP_COMPLETE), "show" (hooked's show_image under
 * Vibe's MCP name), "/compact" (Vibe's compaction turn).
 * Usage is reported as ACP defines it: running session totals (PromptResponse.usage, usage_update).
 * Every message received is logged (one JSON line each) to $FAKE_ACP_LOG.
 * With $FAKE_ACP_AUTH (a JSON state file), it signs in like Mistral Vibe: `browser-auth` plus
 * `browser-auth-delegated` when the client asks for it (not with $FAKE_ACP_NO_DELEGATED), a first `complete` failing with Vibe's
 * POLL_FAILED text, `_auth/status`, `_auth/signOut`, `logout` (advertised with $FAKE_ACP_LOGOUT),
 * and session/new refused with -32000 while signed out.
 * With $FAKE_ACP_RICH it also advertises images, embedded context and session list / fork / close,
 * echoes each prompt as a user_message_chunk with its own messageId, lists one session started
 * elsewhere, forks, answers Vibe's `_session/delete`, and gives model "smart" its own thinking levels
 * (sent again as config_option_update). Prompts "subagent", "process", "retry" and "attachments"
 * send Vibe-shaped sub-agent and background-process tool calls, a `_session/retrying` notice, and the
 * block types received.
 */
const fs = require('fs');
const LOG = process.env.FAKE_ACP_LOG || null;
const log = (o) => { if (LOG) fs.appendFileSync(LOG, JSON.stringify(o) + '\n'); };
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
log({ note: 'pid', pid: process.pid });
const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });

const AUTH = process.env.FAKE_ACP_AUTH || null;
const signedIn = () => { try { return JSON.parse(fs.readFileSync(AUTH, 'utf8')).signedIn === true; } catch (_) { return false; } };
const setSignedIn = (v) => fs.writeFileSync(AUTH, JSON.stringify({ signedIn: v }));
const DELEGATED = 'browser-auth-delegated';
const attempts = new Map(); // attemptId -> complete calls so far

function authenticate(m, reply, fail) {
  const p = m.params || {};
  const meta = p._meta || {};
  if (p.methodId === 'browser-auth') { setSignedIn(true); return reply({}); }
  if (p.methodId !== DELEGATED) return fail(-32602, 'Unsupported auth method: ' + p.methodId);
  if ((meta.action || 'start') === 'start') {
    const attemptId = 'att-' + (attempts.size + 1);
    attempts.set(attemptId, 0);
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    return reply({ _meta: { [DELEGATED]: { attemptId, signInUrl: 'https://auth.example.test/sign-in?complete_token=secret-' + attemptId, expiresAt } } });
  }
  if (!attempts.has(meta.attemptId)) return fail(-32602, 'Unknown browser sign-in attempt: ' + meta.attemptId);
  const n = attempts.get(meta.attemptId) + 1;
  attempts.set(meta.attemptId, n);
  if (n === 1) return fail(-32602, 'Browser sign-in status could not be retrieved.');
  setTimeout(() => {
    attempts.delete(meta.attemptId);
    setSignedIn(true);
    reply({ _meta: { [DELEGATED]: { attemptId: meta.attemptId, persistResult: 'env_file', status: 'completed' } } });
  }, Number(process.env.FAKE_ACP_SIGNIN_MS || 50));
}

let nextSession = 1;
let nextReq = 900;
const waiting = new Map(); // request id we sent -> resolver
let slowPrompt = null;     // { id, sessionId } of a prompt waiting for a cancel
let turns = 0;             // session totals grow by a fixed amount per turn
let flakyLeft = 0;         // prompts still to fail with a Cloudflare 520 (`flakyN` arms N)
const totals = () => ({ inputTokens: 1000 * turns, outputTokens: 100 * turns, totalTokens: 1100 * turns, cachedReadTokens: 500 * turns });
const usageUpdate = (sid) => update(sid, { sessionUpdate: 'usage_update', used: 2000 + turns, size: 128000, cost: { amount: 0.01 * turns, currency: 'USD' } });
const endWith = (m, text) => {
  turns++;
  update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  usageUpdate(m.params.sessionId);
  send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: totals() } });
};

const CONFIG = [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'fast', options: [{ value: 'fast', name: 'Fast' }, { value: 'smart', name: 'Smart' }] },
  { id: 'thought', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: 'low', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
];
const RICH = !!process.env.FAKE_ACP_RICH;
let nextFork = 1;
let nextMsg = 1;
const configFor = () => {
  const model = CONFIG[0].currentValue;
  if (!RICH) return CONFIG;
  const levels = model === 'smart' ? ['low', 'high', 'max'] : ['low', 'high'];
  CONFIG[1].options = levels.map((v) => ({ value: v, name: v[0].toUpperCase() + v.slice(1) }));
  if (!levels.includes(CONFIG[1].currentValue)) CONFIG[1].currentValue = levels[0];
  return CONFIG;
};
const MODES = { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'yolo', name: 'Bypass permissions' }, { id: 'plan', name: 'Plan' }, { id: 'smart-approve', name: 'Smart approve' }] };

function request(method, params) {
  const id = nextReq++;
  send({ jsonrpc: '2.0', id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

async function runPrompt(m) {
  const sid = m.params.sessionId;
  const text = (m.params.prompt || []).map((b) => b.text || '').join('');
  if (RICH) update(sid, { sessionUpdate: 'user_message_chunk', messageId: 'msg-' + nextMsg++, content: { type: 'text', text } });
  const fl = /flaky(\d)/.exec(text);
  if (fl) flakyLeft = Number(fl[1]);
  if (flakyLeft > 0) {
    flakyLeft--;
    const body = '<!DOCTYPE html><html><head><title>example.com | 520: Web server is returning an unknown error</title></head><body><h1>Web server is returning an unknown error</h1></body></html>';
    return send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: `API error occurred: Status 520 Content-Type "text/html; charset=UTF-8". Body: ${body}` } });
  }
  if (text.includes('Continue where you stopped')) return endWith(m, 'recovered');
  if (text.includes('slow')) { slowPrompt = { id: m.id, sessionId: sid }; return; }
  if (text.includes('hang')) return; // never answers, ignores session/cancel: the watchdog must kill it
  if (text.includes('attachments')) return endWith(m, JSON.stringify((m.params.prompt || []).map((b) => b.type)));
  if (text.includes('subagent')) {
    const meta = { tool_name: 'task', effect_kind: 'subagent', agent: 'explore', task: 'Find the config\nthen report' };
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 'sa1', title: 'explore', kind: 'think', status: 'in_progress', rawInput: { agent: 'explore', task: meta.task }, _meta: meta });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'sa1', status: 'completed', _meta: { ...meta, child_session_id: 'child-1', turn_count: 3, response: 'Found it in a.toml' } });
    return endWith(m, 'delegated');
  }
  if (text.includes('process')) {
    const meta = (name) => ({ tool_name: name, effect_kind: 'process' });
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 'p1', title: 'Starting npm run dev', kind: 'execute', status: 'in_progress', rawInput: { command: 'npm run dev' }, _meta: meta('process.start') });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'p1', status: 'completed', rawOutput: { toolName: 'process.start', processId: 'process-aa-01', status: 'running' }, _meta: meta('process.start') });
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 'p2', title: 'Starting sleep 5', kind: 'execute', status: 'in_progress', rawInput: { command: 'sleep 5' }, _meta: meta('process.start') });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'p2', status: 'completed', rawOutput: { toolName: 'process.start', processId: 'process-bb-02', status: 'running' }, _meta: meta('process.start') });
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 'p3', title: 'Stopping process bb-02', kind: 'execute', status: 'in_progress', rawInput: { processId: 'process-bb-02' }, _meta: meta('process.stop') });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'p3', status: 'completed', rawOutput: { toolName: 'process.stop', processId: 'process-bb-02', status: 'stopped', exitCode: 143 }, _meta: meta('process.stop') });
    return endWith(m, 'started');
  }
  if (text.includes('retry')) {
    send({ jsonrpc: '2.0', method: '_session/retrying', params: { sessionId: sid, category: 'rate_limit', detail: 'Rate limited, retrying in 2s' } });
    return setTimeout(() => endWith(m, 'after retry'), Number(process.env.FAKE_ACP_RETRY_MS || 300));
  }
  if (text === '/compact') {
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Compacting conversation history...', kind: 'other', status: 'in_progress' });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' });
    return send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
  }
  if (text.includes('question')) {
    const answer = await request('elicitation/create', {
      sessionId: sid, toolCallId: 'q-call', message: 'User input required', mode: 'form',
      requestedSchema: {
        type: 'object', required: ['q0', 'q1'],
        properties: {
          q0: { type: 'string', title: 'Color', description: 'Which color?', oneOf: [{ const: 'Red', title: 'Red' }, { const: 'Blue', title: 'Blue' }] },
          q1: { type: 'array', title: 'Sizes', description: 'Which sizes?', items: { anyOf: [{ const: 'S', title: 'S' }, { const: 'L', title: 'L' }] } },
        },
      },
    });
    log({ note: 'elicitation', answer });
    return endWith(m, 'thanks');
  }
  if (text.includes('fail')) {
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 'f' + turns, title: 'false', kind: 'execute', status: 'pending', rawInput: { command: 'false' }, _meta: { tool_name: 'bash' } });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'f' + turns, status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'exit 1' } }] });
    return endWith(m, 'it failed');
  }
  if (text.includes('done')) return endWith(m, 'All finished.\nLOOP_COMPLETE');
  if (text.includes('show')) {
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 's1', title: 'mcp_hooked.show_image', kind: 'other', status: 'pending', rawInput: { path: 'shot.png', compare: 'before.png' }, _meta: { tool_name: 'mcp_hooked.show_image' } });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 's1', status: 'completed' });
    return endWith(m, 'shown');
  }
  update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Let me think.' } });
  update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } });
  update(sid, { sessionUpdate: 'plan', entries: [{ content: 'Write the file', priority: 'high', status: 'in_progress' }, { content: 'Report', priority: 'low', status: 'pending' }] });
  update(sid, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Write foo.txt', kind: 'edit', status: 'pending', rawInput: { path: 'foo.txt', content: 'hi' }, _meta: { tool_name: 'write_file' } });
  const answer = await request('session/request_permission', {
    sessionId: sid,
    toolCall: { toolCallId: 't1', title: 'Write foo.txt', kind: 'edit', rawInput: { path: 'foo.txt', content: 'hi' } },
    options: [
      { optionId: 'ok-once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'ok-always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'no', name: 'Reject', kind: 'reject_once' },
    ],
  });
  log({ note: 'permission', answer });
  const allowed = answer && answer.outcome && answer.outcome.optionId && answer.outcome.optionId !== 'no';
  update(sid, {
    sessionUpdate: 'tool_call_update', toolCallId: 't1', status: allowed ? 'completed' : 'failed',
    content: allowed ? [{ type: 'diff', path: '/tmp/acp-fake/foo.txt', oldText: null, newText: 'hi' }] : [{ type: 'content', content: { type: 'text', text: 'rejected' } }],
  });
  update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: allowed ? 'world' : 'skipped' } });
  update(sid, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'review', description: 'Review the changes' }, { name: 'compact', description: 'Compact the history' }] });
  update(sid, { sessionUpdate: 'session_info_update', title: 'Fake session title' });
  turns++;
  usageUpdate(sid);
  send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: totals() } });
}

function handle(m) {
  log({ dir: 'in', ...m });
  if (m.id !== undefined && m.method === undefined) {
    const r = waiting.get(m.id);
    if (r) { waiting.delete(m.id); r(m.result); }
    return;
  }
  const reply = (result) => send({ jsonrpc: '2.0', id: m.id, result });
  const fail = (code, message) => send({ jsonrpc: '2.0', id: m.id, error: { code, message } });
  switch (m.method) {
    case 'initialize': {
      const delegated = !!(m.params && m.params.clientCapabilities && m.params.clientCapabilities._meta && m.params.clientCapabilities._meta[DELEGATED]);
      const authMethods = AUTH ? [{ id: 'browser-auth', name: 'Sign in with Mistral' }, ...(delegated && !process.env.FAKE_ACP_NO_DELEGATED ? [{ id: DELEGATED, name: 'Sign in with Mistral (delegated)' }] : [])] : [];
      const agentCapabilities = {
        loadSession: true, ...(process.env.FAKE_ACP_LOGOUT ? { auth: { logout: {} } } : {}),
        ...(RICH ? { promptCapabilities: { image: true, audio: false, embeddedContext: true }, sessionCapabilities: { list: {}, fork: {}, close: {} } } : {}),
      };
      return reply({ protocolVersion: 1, agentCapabilities, agentInfo: { name: 'fake-agent', title: 'Fake Agent', version: '0.1' }, authMethods });
    }
    case 'authenticate':
      return authenticate(m, reply, fail);
    case '_auth/status':
      if (!AUTH) return fail(-32601, 'Method not found: _auth/status');
      return reply({ authenticated: signedIn(), authState: signedIn() ? 'signed_in' : 'missing_api_key', signOutAvailable: signedIn() });
    case '_auth/signOut':
    case 'logout':
      if (!AUTH) return fail(-32601, 'Method not found: ' + m.method);
      setSignedIn(false);
      return reply({});
    case 'session/new':
      if (AUTH && !signedIn()) return fail(-32000, 'Missing API key for mistral provider.');
      return reply({ sessionId: 'acp-sess-' + nextSession++, modes: MODES, configOptions: configFor() });
    case 'session/load':
      update(m.params.sessionId, { sessionUpdate: 'user_message_chunk', messageId: 'imported-1', content: { type: 'text', text: 'replayed prompt' } });
      update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed answer' } });
      // As if the agent had kept the session's last mode.
      return reply({ modes: { ...MODES, currentModeId: 'yolo' }, configOptions: configFor() });
    case 'session/list':
      return reply({ sessions: [{ sessionId: 'ext-1', cwd: process.env.FAKE_ACP_LIST_CWD || '/tmp', title: 'Started elsewhere', updatedAt: '2026-01-02T03:04:05Z' }] });
    case 'session/fork':
      return reply({ sessionId: 'acp-fork-' + nextFork++, modes: MODES, configOptions: configFor() });
    case 'session/close':
      return reply({});
    case '_session/delete':
      if (!RICH) return fail(-32601, 'Method not found: _session/delete');
      return reply({});
    case 'session/set_mode':
      return reply({});
    case 'session/set_config_option': {
      const opt = CONFIG.find((o) => o.id === m.params.configId);
      if (opt) opt.currentValue = m.params.value;
      if (RICH && m.params.configId === 'model') update(m.params.sessionId, { sessionUpdate: 'config_option_update', configOptions: configFor() });
      return reply({ configOptions: configFor() });
    }
    case 'session/prompt':
      runPrompt(m);
      return;
    case 'session/cancel':
      if (slowPrompt) {
        send({ jsonrpc: '2.0', id: slowPrompt.id, result: { stopReason: 'cancelled' } });
        slowPrompt = null;
      }
      return;
    default:
      if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unknown method ' + m.method } });
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    try { handle(JSON.parse(line)); } catch (_) { /* malformed line */ }
  }
});
process.stdin.on('end', () => process.exit(0));
