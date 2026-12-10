/*
 * Engine `acp`: any agent speaking the Agent Client Protocol (https://agentclientprotocol.com) over
 * stdio — JSON-RPC 2.0, one message per line. This is how a provider is added without code:
 *
 *   "providers": { "gemini": { "engine": "acp", "command": "gemini", "args": ["--experimental-acp"] } }
 *
 * Protocol used:
 *   client → agent : initialize, session/new, session/load, session/prompt, session/cancel (notif.),
 *                    session/set_mode, session/set_model, session/set_config_option, session/fork,
 *                    session/list, session/close, session/delete
 *   agent → client : session/update notifications (message/thought chunks, tool_call(_update), plan,
 *                    available_commands_update, current_mode_update, config_option_update,
 *                    session_info_update, usage_update) and requests: session/request_permission
 *                    (→ the dashboard's permission card), elicitation/create (→ a question).
 * The client advertises no fs / terminal capability: agents use their own tools.
 * Sign-in (authenticate, logout, Vibe's _auth/* extensions) lives in server/acpAccounts.js.
 *
 * ACP agents keep their history in their own format, so hooked journals what it sees on the wire
 * (server/engines/journal.js) and serves the session list, conversation, Trace lens, todos (ACP
 * `plan`), search and trash from that journal. hooked's own MCP server is injected into every
 * session (`injectHookedMcp: false` to opt out), so `start_session`, `show_panel`… work from these
 * agents too.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { providerEnv, modelMatches } from '../providerConfig.js';
import { blankSummary } from '../transcript.js';
import { IMAGES_DIR } from '../images.js';
import { UPLOADS_DIR, uploadContentType } from '../uploads.js';
import { toolSignature } from '../../src/lib/loopGuard.js';
import { suggestFollowup, followupsOn } from '../followup.js';
import {
  openJournal, journalFile, journalRoot, scanJournal, journalConversation, journalTrace, journalToolDetail,
  journalMessageText, journalTodos, journalContext, journalToolPaths, journalSetArchived,
  journalScreenshots, journalFileOps, journalToolCall, journalListTrashed, journalRestore,
  journalSubagents, journalBackgroundJobs, journalUserIds, journalCopy, findTrashedJournal, readJournal,
} from './journal.js';
import { vibeSubagent, vibeProcess, vibeDeleteSession } from './acpVibe.js';
import { AcpClient, ACP_DEFER, commandOf } from './acpClient.js';
import { acpAccounts } from '../acpAccounts.js';
import { RETRY_MAX, isTransientError, retryDelayMs } from './turnErrors.js';

const err400 = (msg) => Object.assign(new Error(msg), { code: 400 });

function commandAvailable(cmd) {
  if (!cmd) return false;
  try {
    if (cmd.includes('/')) { fs.accessSync(cmd, fs.constants.X_OK); return true; }
    return spawnSync('which', [cmd], { stdio: 'ignore' }).status === 0;
  } catch (_) { return false; }
}

// ── Helpers ─────────────────────────────────────────────────────────────────────────────────────
const textOfBlock = (c) => (c && typeof c.text === 'string' ? c.text : '');

// ACP tool-call content → { output, diffs }.
function toolContent(content) {
  let output = '';
  const diffs = [];
  for (const c of Array.isArray(content) ? content : []) {
    if (!c) continue;
    if (c.type === 'content' && c.content) output += (output ? '\n' : '') + textOfBlock(c.content);
    else if (c.type === 'diff' && c.path) diffs.push({ path: c.path, oldText: c.oldText ?? null, newText: c.newText ?? '' });
  }
  return { output: output || null, diffs };
}

// A structured tool result small enough to journal as is.
function rawObject(raw) {
  if (!raw || typeof raw !== 'object') return false;
  try { return JSON.stringify(raw).length <= 4000; } catch (_) { return false; }
}

function rawOutputText(raw) {
  if (raw == null) return null;
  if (typeof raw === 'string') return raw;
  try { return JSON.stringify(raw, null, 2).slice(0, 8000); } catch (_) { return null; }
}

// hooked permission mode → the agent's mode id. Explicit `modes` mapping first, then a guess by
// id/name among the modes the agent advertised, patterns tried in order of preference: `auto`
// (a classifier decides) prefers a "smart" mode over plain auto-approval.
const YOLO = /bypass|yolo|full.?access/i;
const MODE_GUESS = {
  default: [/^(default|ask|normal|manual|read[-_ ]?only)$/i],
  acceptEdits: [/accept.?edits|auto.?edit/i],
  plan: [/plan/i],
  auto: [/smart/i, /^(auto|bypass|yolo|full.?access|agent)/i],
  bypassPermissions: [YOLO, /auto/i],
  dontAsk: [YOLO, /auto/i],
};
const HOOKED_MODES = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'];
function agentModeFor(target, provider, available) {
  if (provider && provider.modes && provider.modes[target]) return provider.modes[target];
  const list = Array.isArray(available) ? available : [];
  for (const re of MODE_GUESS[target] || []) {
    const hit = list.find((m) => re.test(m.id || '') || re.test(m.name || ''));
    if (hit) return hit.id;
  }
  return null;
}

// The agent's current mode → hooked's permission mode, or null when none maps to it.
function hookedModeOf(st) {
  if (!st.acpModeId) return null;
  return HOOKED_MODES.find((m) => agentModeFor(m, st.providerConfig, st.acpModes) === st.acpModeId) || null;
}

// Session config options (newer ACP): the one of a category ('model', 'mode', 'thought_level').
function configOption(st, category, idRe) {
  const opts = Array.isArray(st.acpConfigOptions) ? st.acpConfigOptions : [];
  return opts.find((o) => o && (o.category === category || (idRe && idRe.test(String(o.id || ''))))) || null;
}
const EFFORT_RE = /thought|thinking|effort|reasoning/i;

// A select option's choices, groups flattened.
function selectChoices(opt) {
  return (opt && Array.isArray(opt.options) ? opt.options : []).flatMap((o) => (o && Array.isArray(o.options) ? o.options : [o])).filter((o) => o && o.value != null);
}

// The advertised value matching `wanted` (by value, then by name or description, case-insensitive), or null.
function matchChoice(choices, wanted) {
  const w = String(wanted).toLowerCase();
  const hit = choices.find((c) => String(c.value) === String(wanted))
    || choices.find((c) => String(c.value).toLowerCase() === w)
    || choices.find((c) => String(c.name || '').toLowerCase() === w)
    || choices.find((c) => String(c.description || '').toLowerCase() === w);
  return hit ? String(hit.value) : null;
}

function resolveChoice(choices, wanted, what) {
  if (!choices.length) return String(wanted);
  const v = matchChoice(choices, wanted);
  if (v == null) throw err400(`${what} "${wanted}" is not available for this agent (available: ${choices.map((c) => c.value).join(', ')})`);
  return v;
}

// What a session/new (or load) response says about models, modes and config options.
function absorbSessionSetup(st, r) {
  if (!r || typeof r !== 'object') return;
  if (r.modes && Array.isArray(r.modes.availableModes)) {
    st.acpModes = r.modes.availableModes.map((m) => ({ id: m.id, name: m.name || m.id, description: m.description || '' }));
    st.acpModeId = r.modes.currentModeId || null;
  }
  if (r.models && Array.isArray(r.models.availableModels)) {
    st.acpModels = r.models.availableModels.map((m) => ({ id: m.modelId || m.id, name: m.name || m.modelId || m.id }));
    st.model = r.models.currentModelId || st.model;
  }
  if (Array.isArray(r.configOptions)) st.acpConfigOptions = r.configOptions;
  const mo = configOption(st, 'model', /^model$/i);
  if (mo && mo.currentValue) st.model = String(mo.currentValue);
}

// Per-provider launch options learnt from the last live session (models, modes, efforts): an ACP
// agent cannot be asked for them without opening a session, so the « New session » pickers use
// the last answer, kept on disk next to the provider's journals.
function optionsFile(providerId) {
  return path.join(journalRoot(), providerId, '.options.json');
}
// Also keeps what `initialize` advertised (capabilities, sign-in methods) and the effort levels
// seen per model: the levels follow the model (Vibe resends them after a model switch).
function rememberOptions(st) {
  const providerId = st.provider;
  if (!providerId) return;
  const prev = readOptionsCache(providerId) || {};
  const effortOpt = configOption(st, 'thought_level', EFFORT_RE);
  const modelOpt = configOption(st, 'model', /^model$/i);
  const models = modelOpt
    ? selectChoices(modelOpt).map((o) => ({ id: String(o.value), name: o.name || String(o.value) }))
    : (st.acpModels || prev.models || []);
  const efforts = effortOpt ? selectChoices(effortOpt).map((o) => String(o.value)) : (st.acpConfigOptions ? [] : prev.efforts || []);
  const current = modelOpt && modelOpt.currentValue != null ? String(modelOpt.currentValue) : null;
  const effortsByModel = { ...(prev.effortsByModel || {}) };
  if (current && effortOpt) effortsByModel[current] = efforts;
  const out = {
    at: new Date().toISOString(),
    models,
    efforts,
    effortsByModel,
    modes: st.acpModes || prev.modes || [],
    agentCapabilities: st.acpCaps || prev.agentCapabilities || null,
    authMethods: st.acpAuthMethods || prev.authMethods || [],
    agent: st.acpAgent || prev.agent || null,
  };
  try {
    fs.mkdirSync(path.dirname(optionsFile(providerId)), { recursive: true });
    fs.writeFileSync(optionsFile(providerId), JSON.stringify(out));
  } catch (_) { /* best effort */ }
}

function readOptionsCache(providerId) {
  try { return JSON.parse(fs.readFileSync(optionsFile(providerId), 'utf8')); } catch (_) { return null; }
}

// `agentCapabilities` the agent last advertised, memoised on the cache file's mtime.
const capsMemo = new Map();
function cachedAgentCaps(providerId) {
  let mtime;
  try { mtime = fs.statSync(optionsFile(providerId)).mtimeMs; } catch (_) { return null; }
  const c = capsMemo.get(providerId);
  if (c && c.mtime === mtime) return c.caps;
  const caps = (readOptionsCache(providerId) || {}).agentCapabilities || null;
  capsMemo.set(providerId, { mtime, caps });
  return caps;
}

const sessionCap = (caps, name) => !!(caps && caps.sessionCapabilities && caps.sessionCapabilities[name]);

// hooked capabilities that follow what the agent advertises.
function capsFromAgent(a) {
  return {
    resume: !!a.loadSession,
    images: !!(a.promptCapabilities && a.promptCapabilities.image),
    // ACP's session/fork copies the whole session: no message to cut at.
    fork: sessionCap(a, 'fork'),
  };
}

// ACP wire entry from hooked's normalized MCP server shape: { command, args, env } for stdio,
// { type, url, headers } for http/sse. Returns null for a shape ACP cannot carry.
function acpMcpServer(name, srv) {
  if (!srv) return null;
  if (srv.command) {
    return {
      name,
      command: srv.command,
      args: Array.isArray(srv.args) ? srv.args : [],
      env: Object.entries(srv.env || {}).map(([k, v]) => ({ name: k, value: String(v) })),
    };
  }
  if (srv.url) {
    const headers = Object.entries(srv.headers || {}).map(([k, v]) => ({ name: k, value: String(v) }));
    return { type: srv.type === 'sse' ? 'sse' : 'http', name, url: srv.url, headers };
  }
  return null;
}

// ── Incoming requests (permissions, questions) ──────────────────────────────────────────────────
function pickOption(options, kinds) {
  for (const k of kinds) {
    const o = (options || []).find((x) => x.kind === k);
    if (o) return o.optionId;
  }
  return null;
}

function questionsFromSchema(schema) {
  const props = (schema && schema.properties) || {};
  return Object.keys(props).map((key) => {
    const p = props[key] || {};
    const oneOf = p.oneOf || (p.items && (p.items.anyOf || p.items.oneOf)) || (Array.isArray(p.enum) ? p.enum.map((v) => ({ const: v })) : []);
    return {
      key,
      question: p.description || p.title || key,
      header: p.title || '',
      multiSelect: p.type === 'array',
      options: oneOf.map((o) => ({ label: String(o.title || o.const || o) })),
    };
  });
}

// A question card's answer → the form content, or null (declined). Agents reject an empty field,
// so a free-text answer fills every question and a question left blank says so.
const NO_ANSWER = '(no answer)';
function elicitationContent(questions, resp) {
  if (!resp || !questions.length) return null;
  const free = typeof resp.freeTextAnswer === 'string' ? resp.freeTextAnswer.trim() : '';
  if (!free && !Array.isArray(resp.selections)) return null;
  const content = {};
  questions.forEach((q, i) => {
    let values;
    if (free) values = [free];
    else {
      const sel = resp.selections[i] || {};
      const labels = (Array.isArray(sel.indices) ? sel.indices : []).map((n) => q.options[n] && q.options[n].label).filter(Boolean);
      const other = typeof sel.other === 'string' ? sel.other.trim() : '';
      values = q.multiSelect ? [...labels, ...(other ? [other] : [])] : [other || labels[0]].filter(Boolean);
    }
    if (!values.length) values = [NO_ANSWER];
    content[q.key] = q.multiSelect ? values : values[0];
  });
  return content;
}

function handleAgentRequest(st, client, reqId, method, params) {
  if (method === 'session/request_permission') {
    const tc = params.toolCall || {};
    const tcId = tc.toolCallId || null;
    const toolName = tc.title || (st._toolNames && st._toolNames[tcId]) || tc.kind || 'tool';
    const options = (params.options || []).map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind }));
    const ask = { kind: 'permission', id: 'acp:' + reqId, toolName, input: tc.rawInput || null, options, resolve: null };
    const answer = (resp) => {
      const deny = !resp || resp.behavior === 'deny';
      const optionId = deny
        ? pickOption(options, ['reject_once', 'reject_always'])
        : pickOption(options, resp.allowAlways ? ['allow_always', 'allow_once'] : ['allow_once', 'allow_always']);
      client.send({
        jsonrpc: '2.0', id: reqId,
        result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } },
      });
    };
    ask.resolve = (resp) => {
      if (st.pendingAsk === ask) { st.pendingAsk = null; st.sdkState = 'running'; st.busy = true; }
      answer(resp);
      if (st._emit) st._emit();
    };
    if (st.autoApprove) { answer({ behavior: 'allow' }); return ACP_DEFER; }
    st.pendingAsk = ask;
    st.sdkState = 'requires_action';
    st.busy = false;
    if (st._emit) st._emit(true);
    return ACP_DEFER;
  }
  if (method === 'elicitation/create' || method === 'session/elicitation') {
    // Flat form params (`mode: "form"`, `requestedSchema`), or the older nested mode object.
    const nested = params.mode && typeof params.mode === 'object' ? params.mode : {};
    const schema = params.requestedSchema || params.requested_schema || nested.requestedSchema || nested.requested_schema || {};
    const questions = questionsFromSchema(schema);
    const ask = { kind: 'question', id: 'acp:' + reqId, questions, resolve: null };
    const answer = (resp) => {
      const content = elicitationContent(questions, resp);
      client.send({ jsonrpc: '2.0', id: reqId, result: content ? { action: 'accept', content } : { action: 'decline' } });
    };
    ask.resolve = (resp) => {
      if (st.pendingAsk === ask) { st.pendingAsk = null; st.sdkState = 'running'; st.busy = true; }
      answer(resp);
      if (st._emit) st._emit();
    };
    st.pendingAsk = ask;
    st.sdkState = 'requires_action';
    st.busy = false;
    if (st._emit) st._emit(true);
    return ACP_DEFER;
  }
  // fs/* and terminal/* are not advertised; anything else is unknown.
  return { __error: { code: -32601, message: `method not supported by hooked: ${method}` } };
}

// An extension notification (`_…`) that carries a sentence for the user: { label, text }, or null.
function extNotice(method, params) {
  if (!/^_/.test(method) || !params || typeof params !== 'object') return null;
  const text = ['message', 'detail', 'text', 'reason'].map((k) => params[k]).find((v) => typeof v === 'string' && v.trim());
  if (!text) return null;
  const verb = method.slice(method.lastIndexOf('/') + 1).replace(/^_+/, '');
  const cat = typeof params.category === 'string' ? params.category.replace(/[_-]+/g, ' ') : '';
  return { label: [verb, cat].filter(Boolean).join(': '), text: text.trim().slice(0, 200) };
}

// ── session/update → live registry state + journal ──────────────────────────────────────────────
function handleUpdate(st, method, params) {
  // Another session of the same process (a fork being created) is not this one.
  if (params && params.sessionId && st.acpSessionId && params.sessionId !== st.acpSessionId) return;
  if (method !== 'session/update') {
    const n = extNotice(method, params);
    if (n) {
      st.activity = `${n.label} — ${n.text}`.slice(0, 200);
      st._extActivity = true;
      if (st._emit) st._emit();
    }
    return;
  }
  // An extension notice lasts until the agent sends anything else.
  if (st._extActivity) { st._extActivity = false; st.activity = null; }
  const u = params.update || {};
  const kind = u.sessionUpdate;
  const j = st.acpJournal;
  st.lastMsgAt = Date.now();
  st.sawMsg = true;
  // The turn just proved it is alive: the stall watchdog measures silence from here.
  if (st.acpTurn) armStall(st);
  let dirty = false;
  switch (kind) {
    case 'agent_message_chunk': {
      const text = textOfBlock(u.content);
      if (!text) break;
      st.stream = st.stream || { text: '', thinking: '', tool: null };
      st.stream.text += text;
      st.lastProse = st.stream.text.slice(-4000);
      if (j) j.text(text);
      dirty = true;
      break;
    }
    case 'agent_thought_chunk': {
      const text = textOfBlock(u.content);
      if (!text) break;
      st.stream = st.stream || { text: '', thinking: '', tool: null };
      st.stream.thinking += text;
      if (j) j.thinking(text);
      dirty = true;
      break;
    }
    case 'user_message_chunk': {
      // Our own prompt's echo (journaled by prompt()) or a session/load replay. The agent's id of
      // the message is kept, so ids handed back to it (fork at a message) are its own.
      const mid = typeof u.messageId === 'string' ? u.messageId : null;
      if (!st.acpReplaying) {
        if (j && mid && st._userIdPending) { j.userId(st._userIdPending, mid); st._userIdPending = null; }
      } else if (j && !j.paused) {
        const text = textOfBlock(u.content);
        if (text) j.userChunk(text, mid);
      } else if (mid) {
        const ids = (st._replayUserIds ??= []);
        if (ids.at(-1) !== mid) ids.push(mid);
      }
      break;
    }
    case 'tool_call': {
      st.busy = true;
      if (!st.pendingAsk) st.sdkState = 'running';
      const id = u.toolCallId;
      const raw = u.rawInput && typeof u.rawInput === 'object' ? u.rawInput : {};
      const title = u.title || raw.command || raw.path || raw.file_path || u.kind || 'tool';
      const name = acpToolName(u) || 'tool';
      const meta = u._meta && typeof u._meta === 'object' ? u._meta : null;
      st.activity = String(title).slice(0, 120);
      if (id) { st._toolNames = st._toolNames || {}; st._toolNames[id] = title; }
      if (id && !st.acpReplaying) (st._toolSigs ??= new Map()).set(id, { name, sig: toolSignature(name, raw) });
      st.stream = st.stream || { text: '', thinking: '', tool: null };
      st.stream.tool = String(title).slice(0, 80);
      const { output, diffs } = toolContent(u.content);
      if (j) j.tool({ id, name, title, kind: u.kind || null, input: raw, status: u.status || 'pending', ...(meta ? { meta } : {}), ...(output ? { output } : {}), ...(rawObject(u.rawOutput) ? { rawOutput: u.rawOutput } : {}), ...(diffs.length ? { diffs } : {}) });
      noteToolEnd(st, id, u.status);
      dirty = true;
      break;
    }
    case 'tool_call_update': {
      const id = u.toolCallId;
      const { output, diffs } = toolContent(u.content);
      const out = output || rawOutputText(u.rawOutput);
      const name = acpToolName(u);
      if (j) {
        j.toolUpdate({
          id,
          ...(u.status ? { status: u.status } : {}),
          ...(out != null ? { output: out } : {}),
          ...(rawObject(u.rawOutput) ? { rawOutput: u.rawOutput } : {}),
          ...(u.status === 'failed' ? { error: true } : {}),
          ...(u.rawInput && typeof u.rawInput === 'object' ? { input: u.rawInput } : {}),
          ...(u.title ? { title: u.title } : {}),
          ...(name ? { name } : {}),
          ...(u._meta && typeof u._meta === 'object' ? { meta: u._meta } : {}),
          ...(diffs.length ? { diffs } : {}),
        });
      }
      const t = id && st._toolSigs && st._toolSigs.get(id);
      if (t && u.rawInput && typeof u.rawInput === 'object') t.sig = toolSignature(t.name, u.rawInput);
      noteToolEnd(st, id, u.status);
      if (u.status === 'completed' || u.status === 'failed') { st.activity = null; if (st.stream) st.stream.tool = null; }
      dirty = true;
      break;
    }
    case 'plan': {
      const todos = (Array.isArray(u.entries) ? u.entries : []).map((e) => ({ content: String(e.content || ''), status: e.status || 'pending', priority: e.priority || null }));
      st.todos = todos;
      if (j) j.todos(todos);
      dirty = true;
      break;
    }
    case 'available_commands_update': {
      const cmds = Array.isArray(u.availableCommands) ? u.availableCommands : [];
      st.liveCommands = cmds.map((c) => ({ name: c.name, description: c.description || '', argumentHint: (c.input && c.input.hint) || '' }));
      lastCommands.set(st.provider, st.liveCommands);
      break;
    }
    case 'current_mode_update':
      st.acpModeId = u.currentModeId || st.acpModeId;
      // The agent switched on its own (or confirms ours): follow it unless ours already maps there.
      if (agentModeFor(st.permissionMode, st.providerConfig, st.acpModes) !== st.acpModeId) st.permissionMode = hookedModeOf(st) || st.permissionMode;
      dirty = true;
      break;
    case 'config_option_update':
    case 'config_options_update':
      if (Array.isArray(u.configOptions)) {
        st.acpConfigOptions = u.configOptions;
        absorbSessionSetup(st, { configOptions: u.configOptions });
        // The effort levels may have followed a model switch.
        if (!st.acpReplaying) rememberOptions(st);
      }
      dirty = true;
      break;
    case 'session_info_update':
      if (u.title && j) j.meta({ title: String(u.title).slice(0, 200) });
      dirty = true;
      break;
    case 'usage_update': {
      // Unstable in ACP: tokens in context now (`used`), window (`size`), cumulative session cost.
      const used = Number(u.used) || null;
      const size = Number(u.size) || null;
      if (used) st.lastUsage = { ts: new Date().toISOString(), contextTokens: used, ttl: null, contextWindow: size };
      if (j && (used || u.cost)) j.usageTotal({ contextTokens: used, contextWindow: size, ...(u.cost && typeof u.cost.amount === 'number' ? { cost: u.cost.amount } : {}) });
      dirty = true;
      break;
    }
    default:
      break;
  }
  if (dirty && st._emit) st._emit();
}

// The tool's own name when the agent gives one (`_meta`), else its ACP kind, else its title.
function acpToolName(u) {
  const meta = u._meta && typeof u._meta === 'object' ? u._meta : {};
  const own = meta.tool_name || meta.toolName || (meta.claudeCode && meta.claudeCode.toolName);
  if (typeof own === 'string' && own) return own;
  if (u.kind && u.kind !== 'other') return u.kind;
  return u.title || u.kind || null;
}

// Loop guard (cf. noteToolResult in agent.js): a tool call reached its final status.
function noteToolEnd(st, id, status) {
  if (status !== 'completed' && status !== 'failed') return;
  const t = id && st._toolSigs && st._toolSigs.get(id);
  if (!t) return;
  st._toolSigs.delete(id);
  if (typeof st.onToolResult === 'function') { try { st.onToolResult({ ...t, isError: status === 'failed' }); } catch (_) {} }
}

// The last « / » list an agent declared, per provider (the New session composer has no session).
const lastCommands = new Map();

// ── Driver ──────────────────────────────────────────────────────────────────────────────────────
// Composer attachments → content blocks: image paths (hooked's images dir) become image blocks
// when the agent takes images, "Attached file:" lines (hooked's uploads) become resource links
// (ACP baseline), or images. Only files inside those two dirs are read; anything else stays text.
const ATTACHED_RE = /^Attached file: (\/.+?)[ \t]*$/gm;
const IMAGE_PATH_RE = /(^|\s)(\/[^\s]*\/images\/[^\s]+\.(?:png|jpe?g|gif|webp))(?=\s|$)[ \t]?/gi;
const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

function realInside(p, dir) {
  try {
    const base = fs.realpathSync(dir);
    const real = fs.realpathSync(p);
    return real.startsWith(base + path.sep) ? real : null;
  } catch (_) { return null; }
}

function attachmentBlock(p, dir, { image }) {
  const real = realInside(p, dir);
  let stat;
  try { stat = real && fs.statSync(real); } catch (_) { stat = null; }
  if (!stat || !stat.isFile()) return null;
  const uri = pathToFileURL(real).href;
  const imageMime = IMAGE_MIME[path.extname(real).toLowerCase()];
  if (image && imageMime && stat.size <= MAX_IMAGE_BYTES) {
    try { return { type: 'image', mimeType: imageMime, data: fs.readFileSync(real).toString('base64'), uri }; } catch (_) { return null; }
  }
  const mimeType = imageMime || uploadContentType(real).contentType.split(';')[0];
  return { type: 'resource_link', uri, name: path.basename(real), mimeType, size: stat.size };
}

function promptBlocks(st, text) {
  const s = String(text == null ? '' : text);
  const pc = (st.acpCaps && st.acpCaps.promptCapabilities) || {};
  const image = !!pc.image;
  const files = [];
  let body = s.replace(ATTACHED_RE, (line, p) => {
    const b = attachmentBlock(p, UPLOADS_DIR, { image });
    if (!b) return line;
    files.push(b);
    return '';
  });
  if (image) {
    body = body.replace(IMAGE_PATH_RE, (m, pre, p) => {
      const b = attachmentBlock(p, IMAGES_DIR, { image });
      if (!b || b.type !== 'image') return m;
      files.push(b);
      return pre;
    });
  }
  if (!files.length) return [{ type: 'text', text: s }];
  body = body.trim();
  return [...(body ? [{ type: 'text', text: body }] : []), ...files];
}

// Sent in place of the user when hooked retries a turn: not journaled as a user message.
const RETRY_PROMPT = 'Your last request failed with a temporary API error. Continue where you stopped.';

function clearRetry(st) {
  if (st.acpRetryTimer) clearTimeout(st.acpRetryTimer);
  st.acpRetryTimer = null;
  st.retryAt = null;
}

// A turn that receives no update from the agent for a long while is considered dead. The agent
// process is alive but its model stream hung (a dropped connection it never notices): neither the
// session/prompt response nor an exit ever arrives, so the session would stay busy ("working")
// forever. The watchdog rearms on every update, so it measures silence, not turn length. It first
// sends a graceful session/cancel; if the turn still runs after a short grace period, the agent is
// killed, which runs the regular exit path — the session ends and can be resumed. A pending
// question or permission suspends it: waiting for the user is not silence.
// HOOKED_ACP_STALL_MS=0 turns the watchdog off; the env also scales the grace period (tests).
function stallMs() {
  const v = Number(process.env.HOOKED_ACP_STALL_MS);
  return Number.isFinite(v) && v >= 0 ? v : 30 * 60_000;
}

function clearStall(st) {
  if (st.acpStallTimer) clearTimeout(st.acpStallTimer);
  st.acpStallTimer = null;
}

function armStall(st) {
  clearStall(st);
  const ms = stallMs();
  if (ms <= 0 || !st.acpTurn || st.ended || st.pendingAsk) return;
  st.acpStallTimer = setTimeout(() => {
    st.acpStallTimer = null;
    if (st.ended || !st.acpTurn || st.pendingAsk) return;
    if (st.acpJournal) st.acpJournal.notice(`No activity for ${Math.round(ms / 60000)} min in this turn: it looks stalled, cancelling it.`);
    if (st.acp && st.acpSessionId) st.acp.notify('session/cancel', { sessionId: st.acpSessionId });
    const grace = Math.min(60_000, ms);
    st.acpStallTimer = setTimeout(() => {
      st.acpStallTimer = null;
      if (st.ended || !st.acpTurn || st.pendingAsk) return;
      if (st.acpJournal) st.acpJournal.notice('The agent did not react to the cancel: killing it. The session can be resumed.');
      if (st.acp) st.acp.close();
    }, grace);
    if (st.acpStallTimer.unref) st.acpStallTimer.unref();
  }, ms);
  if (st.acpStallTimer.unref) st.acpStallTimer.unref();
}

// A turn ended on a temporary model API error (5xx, 429, a dropped connection): send it again
// after a wait, at most RETRY_MAX times in a row. A message from the user, an interrupt or the end
// of the session cancels the wait. HOOKED_ACP_RETRY=0 turns it off.
function scheduleRetry(st, message) {
  if (process.env.HOOKED_ACP_RETRY === '0' || st.ended || st.acpCompacting || !isTransientError(message)
    || (st.acpQueue && st.acpQueue.length)) {
    st.acpRetries = 0;
    return false;
  }
  const attempt = (st.acpRetries || 0) + 1;
  if (attempt > RETRY_MAX) {
    st.acpRetries = 0;
    if (st.acpJournal) st.acpJournal.notice(`Still failing after ${RETRY_MAX} automatic retries. Send a message to try again.`);
    return false;
  }
  st.acpRetries = attempt;
  const ms = Number(process.env.HOOKED_ACP_RETRY_MS) || retryDelayMs(attempt); // the env: tests
  if (st.acpJournal) st.acpJournal.notice(`Temporary API error. Retrying in ${Math.round(ms / 1000)} s (${attempt} of ${RETRY_MAX}).`);
  clearRetry(st);
  st.retryAt = Date.now() + ms;
  st.acpRetryTimer = setTimeout(() => {
    st.acpRetryTimer = null;
    st.retryAt = null;
    if (st.ended || st.acpTurn || st.pendingAsk) return;
    prompt(st, RETRY_PROMPT, { retry: true }).catch(() => {});
  }, ms);
  if (st.acpRetryTimer.unref) st.acpRetryTimer.unref();
  return true;
}

function prompt(st, text, { retry = false } = {}) {
  const client = st.acp;
  if (!client || !st.acpSessionId) return Promise.reject(err400('session not started'));
  if (!retry) { clearRetry(st); st.acpRetries = 0; }
  if (st.acpTurn) {
    // ACP has no steering: a message sent mid-turn waits for the turn to end.
    st.acpQueue = st.acpQueue || [];
    st.acpQueue.push(text);
    return Promise.resolve({ queued: true });
  }
  st.acpTurn = true;
  st.busy = true;
  st.sdkState = 'running';
  st.activity = null;
  st.stream = { text: '', thinking: '', tool: null };
  st.lastProse = null;
  st.lastRequestAt = Date.now();
  // A new prompt: the suggestion on screen and any being computed are stale (cf. server/followup.js).
  st._followupSeq = (st._followupSeq || 0) + 1;
  st.followup = null;
  st._followupUser = String(text || '').slice(-4000);
  // The journal keeps the text as typed: the conversation renders its attachment chips from it.
  // A retry is hooked's, not the user's: no "You" bubble for it.
  st._userIdPending = st.acpJournal && !retry ? st.acpJournal.user(text) : null;
  if (st._emit) st._emit();
  armStall(st);
  return client.call('session/prompt', { sessionId: st.acpSessionId, prompt: promptBlocks(st, text) }, 0).then((res) => {
    endTurn(st, res && res.stopReason, res && res.usage);
    return res;
  }).catch((e) => {
    const message = (e && e.message) || String(e);
    if (st.acpJournal) st.acpJournal.error(message);
    scheduleRetry(st, message);
    endTurn(st, 'error');
    throw e;
  });
}

function endTurn(st, stopReason, usage = null) {
  st.acpTurn = false;
  clearStall(st);
  if (st.acpJournal) {
    // ACP Usage is the session's running total, not this turn's.
    if (usage && typeof usage === 'object') {
      st.acpJournal.usageTotal({
        input: usage.inputTokens || usage.input_tokens || 0,
        output: usage.outputTokens || usage.output_tokens || 0,
        cacheRead: usage.cachedReadTokens || usage.cacheReadTokens || 0,
        cacheWrite: usage.cachedWriteTokens || usage.cacheWriteTokens || 0,
      });
    }
    st.acpJournal.turnEnd(stopReason || null);
  }
  const compacting = !!st.acpCompacting;
  if (compacting) st.turnNoop = true;
  if (stopReason === 'error') st.turnError = true;
  else if (stopReason !== 'cancelled') st.acpRetries = 0; // the API answered: the next failure starts a new count
  st._followupReply = st.lastProse;
  st.stream = null;
  st.activity = null;
  st.busy = false;
  if (!st.pendingAsk) st.sdkState = 'idle';
  if (st._emit) st._emit(true);
  if (typeof st.onTurnEnd === 'function') { try { st.onTurnEnd(); } catch (_) {} }
  const next = st.acpQueue && st.acpQueue.shift();
  if (next && !st.ended) { prompt(st, next).catch(() => {}); return; }
  if (!compacting && stopReason === 'end_turn' && !st.pendingAsk && !st.ended && followupsOn()) {
    // The agent's provider config is not a pi one: the helper falls back to its own defaults.
    suggestFollowup(st, { provider: null }).catch(() => {});
  }
}

async function start(st, opts, ctx) {
  const provider = st.providerConfig || {};
  const cmd = commandOf(provider);
  if (!cmd) { st.error = 'ACP provider has no `command`'; return ctx.failStartup(st); }
  const env = providerEnv(opts.env || process.env, provider);
  const client = new AcpClient(cmd, Array.isArray(provider.args) ? provider.args : [], { cwd: st.cwd, env });
  st.acp = client;
  st._emit = (now) => ctx.emit && ctx.emit(st, now);
  client.onNotification = (m, p) => handleUpdate(st, m, p);
  client.onRequest = (id, m, p) => handleAgentRequest(st, client, id, m, p);
  client.onExit = (why) => {
    clearStall(st);
    st.stream = null;
    st.ended = true;
    st.busy = false;
    st.acpTurn = false;
    if (st.acpJournal) st.acpJournal.flush();
    if (st.pendingAsk) { const r = st.pendingAsk.resolve; st.pendingAsk = null; try { r({ behavior: 'deny' }); } catch (_) {} }
    if (!st.sawMsg) st.error = st.error || why;
    if (st._emit) st._emit(true);
  };
  try {
    const init = await client.call('initialize', INIT_PARAMS, 30_000);
    st.acpAgent = (init && (init.agentInfo || init.agent_info)) || null;
    const caps = (init && init.agentCapabilities) || {};
    st.acpCaps = caps;
    st.acpAuthMethods = Array.isArray(init && init.authMethods) ? init.authMethods.map((m) => ({ id: m.id, name: m.name || m.id })) : [];
    // ACP has no field for extra system instructions or skills: the launch's `instructions` and
    // `plugins` do not reach the agent (docs/providers.md).
    const mcpServers = [];
    // The common (mcp-common.json) and profile servers the caller resolved (opts.mcp) are handed
    // to the agent too — the same set the Claude SDK and pi sessions get — so an ACP agent sees
    // the same tools. hooked's own server comes last; its name is reserved (server/mcpServers.js),
    // so nothing here can shadow it.
    for (const [name, srv] of Object.entries(opts.mcp || {})) {
      const m = acpMcpServer(name, srv);
      if (m) mcpServers.push(m);
      else console.log(`[hooked] MCP server "${name}" has no ACP-compatible shape, not handed to the ACP session`);
    }
    if (provider.injectHookedMcp !== false && ctx.hookedMcp) {
      const m = acpMcpServer('hooked', ctx.hookedMcp());
      if (m) mcpServers.push(m);
    }
    let sessionId;
    let setup = null;
    if (opts.resumeId) {
      if (!caps.loadSession) throw new Error(`${provider.label || st.provider} cannot resume a session (the agent does not support session/load)`);
      sessionId = opts.resumeId;
      // The agent replays the conversation as session/update notifications: already journaled,
      // unless hooked never saw this session (started elsewhere, listed by session/list).
      const jf = journalFile(st.provider, sessionId);
      const fresh = !!jf && !((readJournal(jf) || {}).records || []).length;
      st.acpJournal = openJournal(st.provider, sessionId, { engine: 'acp', cwd: st.cwd });
      if (st.acpJournal && fresh) {
        const known = agentSessionList(st.provider).find((x) => x.id === sessionId);
        if (known && known.title) st.acpJournal.meta({ title: known.title });
      }
      if (st.acpJournal && !fresh) st.acpJournal.paused = true;
      st.acpReplaying = true;
      st._replayUserIds = [];
      try { setup = await client.call('session/load', { sessionId, cwd: st.cwd, mcpServers }, 120_000); } finally { st.acpReplaying = false; }
      if (st.acpJournal) {
        st.acpJournal.paused = false;
        if (fresh) st.acpJournal.flush();
        else remapUserIds(st.acpJournal, st._replayUserIds);
      }
      st._replayUserIds = null;
      // The replay drove the live state too: the session is idle once loaded.
      Object.assign(st, { lastProse: null, stream: null, activity: null, busy: false, sdkState: 'idle' });
    } else {
      setup = await client.call('session/new', { cwd: st.cwd, mcpServers }, 60_000);
      sessionId = setup && setup.sessionId;
      if (!sessionId) throw new Error('the agent returned no session id');
      st.acpJournal = openJournal(st.provider, sessionId, {
        engine: 'acp', cwd: st.cwd, agent: st.acpAgent ? { name: st.acpAgent.name || null, version: st.acpAgent.version || null } : null,
      });
    }
    st.id = sessionId;
    st.acpSessionId = sessionId;
    absorbSessionSetup(st, setup);
    st.sawMsg = true;
    st.stream = null;
    ctx.setLive(sessionId, st);
    // Launch configuration: model, effort, permission mode (each best effort: an agent that does
    // not expose one keeps its own default).
    const model = opts.model || (!opts.resumeId && provider.defaultModel) || null;
    const effort = opts.effort || (!opts.resumeId && provider.defaultEffort) || null;
    // A model or effort the agent refuses must not stay silent: the conversation says so.
    const warn = (e) => {
      const msg = (e && e.message) || String(e);
      console.warn(`[hooked] ${st.provider} ${sessionId}: ${msg}`);
      if (st.acpJournal) st.acpJournal.error(msg);
    };
    if (model) await setConfig(st, { model }).catch(warn);
    if (effort) await setConfig(st, { effort }).catch(warn);
    if (opts.permissionMode) await setMode(st, opts.permissionMode).catch(() => {});
    else st.permissionMode = hookedModeOf(st) || 'default';
    if (st.acpJournal && st.model) st.acpJournal.meta({ model: st.model });
    rememberOptions(st);
    ctx.persistLaunch(sessionId, opts.model || null, opts.effort || null);
    if (opts.prompt && String(opts.prompt).trim()) prompt(st, String(opts.prompt).trim()).catch(() => {});
    ctx.done(st);
  } catch (e) {
    const tail = client.stderr ? ` — ${client.stderr.trim().split('\n').slice(-2).join(' ')}` : '';
    // -32000 is ACP's "authentication required" (Vibe: UnauthenticatedError).
    st.authRequired = !!(e && e.acpCode === -32000);
    st.error = st.authRequired
      ? `${provider.label || st.provider} is not signed in: sign in from Accounts (top right), then launch again (${(e && e.message) || e})`
      : `${st.provider} start failed: ${(e && e.message) || e}${tail}`;
    if (st.acpJournal) st.acpJournal.paused = false;
    client.close();
    ctx.failStartup(st);
  }
}

function cancel(st) {
  clearRetry(st);
  st.acpRetries = 0;
  if (st.acp && st.acpSessionId) {
    st.acpQueue = [];
    st.acp.notify('session/cancel', { sessionId: st.acpSessionId });
  }
  return Promise.resolve();
}

function setMode(st, target) {
  const modeId = agentModeFor(target, st.providerConfig, st.acpModes);
  const opt = configOption(st, 'mode', /^mode$/i);
  if (!modeId && !opt) return Promise.reject(err400(`this agent has no mode matching "${target}"`));
  const call = opt && !st.acpModes
    ? st.acp.call('session/set_config_option', { sessionId: st.acpSessionId, configId: opt.id, value: modeId || target }, 15_000)
    : st.acp.call('session/set_mode', { sessionId: st.acpSessionId, modeId }, 15_000);
  return call.then(() => { st.permissionMode = target; st.acpModeId = modeId || st.acpModeId; });
}

// Model and effort are checked against what the agent advertises, so a refused value is an error
// instead of a switch that silently did not happen.
async function setConfig(st, { model, effort }) {
  if (model) {
    const opt = configOption(st, 'model', /^model$/i);
    let value;
    if (opt) {
      value = resolveChoice(selectChoices(opt), model, 'model');
      const r = await st.acp.call('session/set_config_option', { sessionId: st.acpSessionId, configId: opt.id, value }, 15_000);
      if (r && Array.isArray(r.configOptions)) absorbSessionSetup(st, { configOptions: r.configOptions });
    } else if (st.acpModels) {
      value = resolveChoice(st.acpModels.map((m) => ({ value: m.id, name: m.name })), model, 'model');
      await st.acp.call('session/set_model', { sessionId: st.acpSessionId, modelId: value }, 15_000);
    } else {
      throw err400('this agent does not let the client pick a model');
    }
    st.model = value;
    st.launchModel = value;
    if (st.acpJournal) st.acpJournal.meta({ model: value });
    rememberOptions(st);
  }
  if (effort) {
    const opt = configOption(st, 'thought_level', EFFORT_RE);
    if (!opt) throw err400('this agent exposes no effort / thinking option');
    const value = resolveChoice(selectChoices(opt), effort, 'effort');
    const r = await st.acp.call('session/set_config_option', { sessionId: st.acpSessionId, configId: opt.id, value }, 15_000);
    if (r && Array.isArray(r.configOptions)) absorbSessionSetup(st, { configOptions: r.configOptions });
    st.effort = value;
    st.launchEffort = value;
  }
}

// Resolves once the agent process is gone (agents such as Vibe lock their session files).
function kill(st) {
  let gone = Promise.resolve();
  if (st.acp) {
    cancel(st);
    gone = st.acp.close();
  }
  if (st.acpJournal) st.acpJournal.flush();
  st.ended = true;
  return gone;
}

// `/compact` as a turn, only for an agent that advertised the command; null when it cannot.
function compact(st) {
  if (!st.acp || !(st.liveCommands || []).some((c) => c && c.name === 'compact')) return null;
  st.acpCompacting = true;
  return prompt(st, '/compact').finally(() => { st.acpCompacting = false; });
}

// After a session/load into an existing journal: the agent's ids of the replayed user messages,
// matched in order (a fork replays its history under new ids).
function remapUserIds(writer, ids) {
  if (!writer || !Array.isArray(ids) || !ids.length) return;
  const recs = journalUserIds(writer.file);
  if (recs.length !== ids.length) return;
  recs.forEach((r, i) => { if ((r.agentId || r.id) !== ids[i]) writer.userId(r.id, ids[i]); });
}

// ── Agent processes outside a session (options, session list, fork) ───────────────────────────
const INIT_PARAMS = {
  protocolVersion: 1,
  // Form elicitation: agents (Vibe) only offer their ask-the-user tool to a client that has it.
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
  clientInfo: { name: 'hooked', version: '1' },
};

// Runs fn(client, init) on a passive agent process (it answers no request), then stops it.
async function withAgent(provider, cwd, fn) {
  const client = new AcpClient(commandOf(provider), Array.isArray(provider.args) ? provider.args : [], { cwd, env: providerEnv(process.env, provider) });
  client.onNotification = () => {};
  client.onRequest = (id, method) => ({ __error: { code: -32601, message: `hooked is not driving a session here (${method})` } });
  try {
    const init = (await client.call('initialize', INIT_PARAMS, 30_000)) || {};
    return await fn(client, init);
  } finally {
    await client.close();
  }
}

const initView = (provider, init) => ({
  provider: provider.id, providerConfig: provider,
  acpCaps: init.agentCapabilities || {},
  acpAuthMethods: Array.isArray(init.authMethods) ? init.authMethods.map((m) => ({ id: m.id, name: m.name || m.id })) : [],
  acpAgent: init.agentInfo || null,
});

// Removes a session hooked opened for itself: session/delete when advertised, else Vibe's
// extension (which also closes it), else session/close.
async function disposeSession(client, caps, sessionId) {
  if (sessionCap(caps, 'delete') && await client.call('session/delete', { sessionId }, 15_000).then(() => true, () => false)) return;
  if (await vibeDeleteSession(client, sessionId)) return;
  if (sessionCap(caps, 'close')) await client.call('session/close', { sessionId }, 15_000).catch(() => {});
}

// One background job per provider and kind, retried no sooner than `every` after the last run.
const BG_KEY = Symbol.for('hooked.acp.background');
const bgJobs = globalThis[BG_KEY] || (globalThis[BG_KEY] = new Map());
function backgroundOnce(key, every, run) {
  const prev = bgJobs.get(key);
  if (prev && (prev.promise || Date.now() - prev.at < every)) return prev.promise || null;
  const job = { at: Date.now(), promise: null };
  job.promise = Promise.resolve().then(run).catch(() => {}).finally(() => { job.promise = null; job.at = Date.now(); });
  bgJobs.set(key, job);
  return job.promise;
}

// Learns models, efforts, modes and capabilities without a user session: a throwaway session in a
// temporary folder, removed again. Off the request path; concurrent calls share one run.
function warmOptions(provider) {
  if (!commandAvailable(commandOf(provider))) return null;
  return backgroundOnce('warm:' + provider.id, 10 * 60_000, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-acp-warm-'));
    try {
      await withAgent(provider, dir, async (client, init) => {
        const view = initView(provider, init);
        rememberOptions(view);
        const r = await client.call('session/new', { cwd: dir, mcpServers: [] }, 60_000);
        if (!r || !r.sessionId) return;
        absorbSessionSetup(view, r);
        rememberOptions(view);
        await disposeSession(client, view.acpCaps, r.sessionId);
      });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}

// ── Sessions the agent knows (session/list) ─────────────────────────────────────────────────────
function agentSessionsFile(providerId) {
  return path.join(journalRoot(), providerId, '.agent-sessions.json');
}
function agentSessionList(providerId) {
  try { return JSON.parse(fs.readFileSync(agentSessionsFile(providerId), 'utf8')).sessions || []; } catch (_) { return []; }
}

const MAX_LISTED = 300;
function refreshAgentSessions(provider) {
  if (!sessionCap(cachedAgentCaps(provider.id), 'list')) return null;
  return backgroundOnce('list:' + provider.id, 10 * 60_000, () => commandAvailable(commandOf(provider)) && withAgent(provider, os.homedir(), async (client) => {
    const sessions = [];
    let cursor = null;
    for (let page = 0; page < 10 && sessions.length < MAX_LISTED; page++) {
      const r = (await client.call('session/list', cursor ? { cursor } : {}, 30_000)) || {};
      for (const x of Array.isArray(r.sessions) ? r.sessions : []) {
        if (x && typeof x.sessionId === 'string') sessions.push({ id: x.sessionId, cwd: x.cwd || null, title: x.title || null, updatedAt: x.updatedAt || null });
      }
      cursor = r.nextCursor || null;
      if (!cursor) break;
    }
    const file = agentSessionsFile(provider.id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), sessions: sessions.slice(0, MAX_LISTED) }));
  }));
}

// Sessions the agent listed that hooked has no journal for, as summaries: resuming one fills its
// journal from the agent's replay.
function agentSessionStubs(provider, known) {
  const out = [];
  for (const x of agentSessionList(provider.id)) {
    if (!x || known.has(x.id) || !x.cwd || !path.isAbsolute(x.cwd)) continue;
    const file = journalFile(provider.id, x.id);
    if (!file || findTrashedJournal(x.id, journalRoot(), provider.id)) continue;
    const s = blankSummary(x.id, file);
    Object.assign(s, {
      provider: provider.id, engine: 'acp', dir: path.dirname(file), project: x.cwd, projectName: path.basename(x.cwd),
      title: x.title || '(untitled)', startTs: x.updatedAt, lastTs: x.updatedAt, agentListed: true,
    });
    out.push(s);
  }
  return out;
}

function scan(provider) {
  const list = scanJournal([provider.id], undefined, { prices: provider.prices });
  const stubs = agentSessionStubs(provider, new Set(list.map((s) => s.id)));
  // Never on the scan's own path: the next scan sees the refreshed list.
  setImmediate(() => refreshAgentSessions(provider));
  return stubs.length ? [...list, ...stubs].sort((a, b) => String(b.lastTs || '').localeCompare(String(a.lastTs || ''))) : list;
}

// ── Fork (session/fork) ─────────────────────────────────────────────────────────────────────────
// Forks on the source's live process when there is one, else on a passive process that loads it.
// The fork is closed there right away (agents such as Vibe lock a session to one process), its
// journal starts as a copy of the source's, and hooked resumes it like any session.
async function fork(id, opts, ctx = {}) {
  const provider = opts.providerConfig || {};
  const src = opts.source || {};
  const cwd = opts.cwd || src.project || process.cwd();
  const live = typeof ctx.liveSession === 'function' ? ctx.liveSession(id) : null;
  const srcFile = src.file || journalFile(provider.id, id);
  let messageId = null;
  if (opts.forkUuid) {
    const hit = journalUserIds(srcFile).find((r) => r.agentId === opts.forkUuid || r.id === opts.forkUuid);
    messageId = hit && hit.agentId;
    if (!messageId) throw err400('this agent cannot fork at that message');
  }
  const onClient = async (client, caps) => {
    if (!sessionCap(caps, 'fork')) throw err400(`${provider.label || provider.id} cannot fork a session (the agent does not support session/fork)`);
    const r = await client.call('session/fork', { sessionId: id, cwd, mcpServers: [], ...(messageId ? { messageId } : {}) }, 120_000);
    if (!r || !r.sessionId) throw new Error('the agent returned no session id');
    if (sessionCap(caps, 'close')) await client.call('session/close', { sessionId: r.sessionId }, 15_000).catch(() => {});
    return r.sessionId;
  };
  const newId = live && live.acp && live.acpSessionId === id && !live.ended
    ? await onClient(live.acp, live.acpCaps || {})
    : await withAgent(provider, cwd, async (client, init) => {
      const caps = init.agentCapabilities || {};
      if (!caps.loadSession) throw err400(`${provider.label || provider.id} cannot load the session to fork`);
      await client.call('session/load', { sessionId: id, cwd, mcpServers: [] }, 120_000);
      return onClient(client, caps);
    });
  const copy = journalCopy(srcFile, provider.id, newId, { untilId: messageId, header: { forkedFrom: id, cwd } });
  return {
    sessionId: newId, cwd, forkedFrom: id,
    discard: () => { if (copy) fs.rmSync(copy, { force: true }); },
  };
}

// ── Options for the pickers ────────────────────────────────────────────────────────────────────
async function options(provider) {
  const cached = readOptionsCache(provider.id);
  // Nothing learnt yet: ask the agent in the background, answer with what there is.
  const warming = !cached || !Array.isArray(cached.models) || !cached.models.length ? !!warmOptions(provider) : false;
  const c = cached || {};
  const levelsOf = (id) => (c.effortsByModel && c.effortsByModel[id]) || (c.efforts && c.efforts.length ? c.efforts : null);
  const patterns = Array.isArray(provider.models) ? provider.models : null;
  const models = (c.models || [])
    .filter((m) => modelMatches(patterns, m.id))
    .map((m) => ({ name: m.id, alias: m.id, label: m.name || m.id, thinking: levelsOf(m.id) }));
  // A configured default the agent never listed yet still shows (first launch).
  if (provider.defaultModel && !models.some((m) => m.name === provider.defaultModel)) {
    models.unshift({ name: provider.defaultModel, alias: provider.defaultModel, label: provider.defaultModel, thinking: null });
  }
  return {
    models,
    activeModel: provider.defaultModel || null,
    defaultEffort: provider.defaultEffort || null,
    thinkingLevels: c.efforts || [],
    // hooked's permission-mode vocabulary (what /api/launch validates), limited to the modes this
    // agent has an equivalent for — mapped by the `modes` setting or by name.
    modes: HOOKED_MODES
      .map((id) => ({ id, agentMode: agentModeFor(id, provider, c.modes) }))
      .filter((m) => m.agentMode)
      .map((m) => ({ id: m.id, label: `${m.id} (${m.agentMode})` })),
    learnedAt: c.at || null,
    warming,
  };
}

// ── Engine ──────────────────────────────────────────────────────────────────────────────────────
const acpEngine = {
  id: 'acp',
  label: 'ACP agent',
  builtin: true,
  capabilities: {
    permissions: true, questions: true, plan: false, modes: true, autoApprove: true,
    models: true, effort: true, resume: true, fork: false, forkAtMessage: false,
    worktree: true, ephemeral: true, images: false,
    todos: true, subagents: true, backgroundJobs: true, workflows: false, screenshots: true, subSessions: false,
    trace: true, search: true, trash: true, rateLimits: false, promptCache: false, commands: true, skills: false,
    mcp: false, mcpLogin: false, memory: false, plugins: false, remoteControl: false, account: false, accounts: true,
    artifacts: false,
  },
  mcpKind: null,
  skillsKind: null,
  // What the agent advertised at its last `initialize` (resume, images, fork); skills only when the
  // provider names its folders. The provider's own `capabilities` still win (registry).
  capabilitiesFor(provider) {
    const learnt = provider && provider.id ? cachedAgentCaps(provider.id) : null;
    if (!learnt && !(provider && provider.skillDirs)) return this.capabilities;
    return { ...this.capabilities, ...(learnt ? capsFromAgent(learnt) : {}), ...(provider && provider.skillDirs ? { skills: true } : {}) };
  },

  detect(provider) { return commandAvailable(commandOf(provider)); },
  available(provider) {
    const cmd = commandOf(provider);
    if (!cmd) return `provider ${provider.id} has no \`command\`: set the agent's ACP command in the hooked settings`;
    return commandAvailable(cmd) ? null : `${cmd} is not installed or not executable (provider ${provider.id})`;
  },
  validateModel(m) { return /^[A-Za-z0-9._:/@+[\] -]{1,160}$/.test(String(m || '')) ? null : 'invalid model: ' + m; },
  validateEffort(e) { return /^[A-Za-z0-9._-]{1,40}$/.test(String(e || '')) ? null : 'invalid effort: ' + e; },

  storeKey(provider) { return 'journal:' + provider.id; },
  scan,
  conversation(s) { return journalConversation(s.file); },
  messageText(s, id) { return journalMessageText(s.file, id); },
  trace(s) { return journalTrace(s.file); },
  toolDetail(s, id) { return journalToolDetail(s.file, id); },
  toolCall(s, id, agentId) { return agentId ? null : journalToolCall(s.file, id); },
  todos(s) { return journalTodos(s.file); },
  subagents(s) { return journalSubagents(s.file, vibeSubagent); },
  backgroundJobs(s) { return journalBackgroundJobs(s.file, vibeProcess); },
  context(s) { return journalContext(s); },
  screenshots(s) { return journalScreenshots(s.file); },
  // The Review lens: the diffs the agent reported on its tool calls.
  fileOps(s) { return journalFileOps(s.file); },
  toolPaths(s, agentId) { return agentId ? [] : journalToolPaths(s.file); },
  // A listed session hooked never journaled is trashed as an empty journal (the agent keeps it).
  setArchived(s, archived) {
    if (archived && s.agentListed && s.file && !fs.existsSync(s.file)) {
      try {
        fs.mkdirSync(path.dirname(s.file), { recursive: true });
        const head = { t: 'session', v: 1, ts: new Date().toISOString(), id: s.id, provider: s.provider, engine: 'acp', cwd: s.project, title: s.title };
        fs.writeFileSync(s.file + '.trashed', JSON.stringify(head) + '\n', { flag: 'wx' });
        return true;
      } catch (_) { return false; }
    }
    return journalSetArchived(s.file, archived);
  },
  listTrashed(provider) { return journalListTrashed([provider.id], undefined, { prices: provider.prices }); },
  restore(provider, id) { return journalRestore(provider.id, id); },
  resumeCommand() { return null; },
  // The provider's `skillDirs` (Vibe: ~/.vibe/skills, .vibe/skills): the agent reads them itself.
  skillRoots(provider, cwds) {
    const home = os.homedir();
    return (provider.skillDirs || []).flatMap((d) => (/^(\/|~(\/|$))/.test(d)
      ? [{ root: d.replace(/^~(?=\/|$)/, home), source: 'user' }]
      : cwds.map((cwd) => ({ root: path.join(cwd, d), source: 'project', project: cwd }))));
  },
  journalFileFor(providerId, id) { return journalFile(providerId, id); },

  driver: {
    start,
    prompt: (st, text) => prompt(st, text),
    cancel,
    setMode,
    setConfig,
    kill,
    compact,
    fork,
    answerQuestion: (st, ask, { selections }) => ask.resolve({ behavior: 'allow', selections }),
    liveCommands: (st) => st.liveCommands || null,
  },
  options,
  slashCommands: (provider, cwd, live) => (live ? live.commands : lastCommands.get(provider.id) || []),
  accounts: acpAccounts,
};

export { acpEngine, AcpClient, agentModeFor, questionsFromSchema, elicitationContent };
