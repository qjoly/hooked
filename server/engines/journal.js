/*
 * Session journal kept by hooked itself, for engines whose agent stores nothing hooked can read
 * (ACP agents, external engine modules). The driver writes what it sees on the wire; this module
 * reads it back in the shapes the dashboard already uses (summary, conversation, trace, todos,
 * context), so such a provider gets the session list, the conversation view, the Trace lens,
 * search and the trash without writing any parser of its own.
 *
 * Layout: <root>/<providerId>/<sessionId>.jsonl — append-only, one JSON record per line:
 *   {t:'session', v:1, id, provider, engine, cwd, ts, title?, model?, agent?, forkedFrom?}   (first line)
 *   {t:'user', ts, id, text}
 *   {t:'user_id', ts, id, agentId}        the agent's own id of a user record (ACP messageId)
 *   {t:'text', ts, text}                    assistant prose (one record per flushed segment)
 *   {t:'thinking', ts, text}
 *   {t:'tool', ts, id, name, title?, kind?, input?, status, meta?}
 *   {t:'tool_update', ts, id, status?, output?, rawOutput?, error?, input?, title?, name?, meta?, diffs?}
 *   {t:'todos', ts, todos:[{content, status, priority?}]}
 *   {t:'usage', ts, input?, output?, cacheRead?, cacheWrite?, cost?, contextTokens?, contextWindow?}   one request
 *   {t:'usage_total', ts, (same fields)}    the session's running totals so far (ACP): latest wins
 *   {t:'meta', ts, title?, model?, mode?, effort?}
 *   {t:'turn_end', ts, stopReason?}
 *   {t:'error', ts, message}
 *   {t:'notice', ts, message}             a line from hooked itself (an automatic retry)
 * A trashed session is renamed `<id>.jsonl.trashed` and leaves the scan.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HOOKED_DIR } from '../config.js';
import { blankSummary } from '../transcript.js';
import { readdirSafe, statSafe, cleanPrompt, truncTitle, toolDetail, toolInputText, toolDiffOps, toolSideQuest, toolShowWork, showToolPaths } from '../util.js';
import { costForUsage } from '../pricing.js';
import { errorSummary } from './turnErrors.js';

const ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;
const PR_URL_RE = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;
const ISSUE_URL_RE = /https:\/\/(?:github\.com\/[\w.-]+\/[\w.-]+\/issues|[\w.-]+\/[\w./-]+?\/-\/(?:issues|work_items))\/\d+/g;

function journalRoot() {
  return process.env.HOOKED_AGENT_SESSIONS_DIR || path.join(HOOKED_DIR, 'agent-sessions');
}

// Session ids come from agents: keep them path-safe (they name a file).
const safeId = (id) => (typeof id === 'string' && ID_RE.test(id) && !id.includes('..') ? id : null);

function journalFile(providerId, sessionId, root = journalRoot()) {
  const sid = safeId(sessionId);
  if (!sid || !/^[a-z][a-z0-9-]{0,31}$/.test(providerId || '')) return null;
  return path.join(root, providerId, sid.replace(/:/g, '_') + '.jsonl');
}

// ── Writer ───────────────────────────────────────────────────────────────────────────────────────
// Text and thinking arrive as deltas: they are buffered and written as one record per segment
// (flushed at a tool call, a turn end, a user message, or when the buffer grows large), so a
// journal holds readable records rather than one line per token.
class JournalWriter {
  constructor(file, header) {
    this.file = file;
    this.buf = { text: '', thinking: '', user: null };
    this.paused = false; // true while an agent replays history (ACP session/load): nothing recorded
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!statSafe(file)) this._append({ t: 'session', v: 1, ts: new Date().toISOString(), ...header });
  }

  _append(rec) {
    if (this.paused) return;
    try { fs.appendFileSync(this.file, JSON.stringify(rec) + '\n'); } catch (_) { /* best effort */ }
  }

  _flush(kind) {
    if (!kind && this.buf.user) {
      const u = this.buf.user;
      this.buf.user = null;
      this._append({ t: 'user', ts: u.ts, id: u.id, text: u.text });
    }
    for (const k of kind ? [kind] : ['thinking', 'text']) {
      const v = this.buf[k];
      if (v && v.trim()) this._append({ t: k, ts: new Date().toISOString(), text: v });
      this.buf[k] = '';
    }
  }

  user(text, id = null) {
    this.flush();
    const uid = id || 'u' + Date.now().toString(36);
    this._append({ t: 'user', ts: new Date().toISOString(), id: uid, text: String(text || '') });
    return uid;
  }
  // A user message replayed in chunks (ACP session/load): one record per message id.
  userChunk(delta, id = null) {
    if (this.paused) return;
    const u = this.buf.user;
    if (u && (!id || u.id === id)) { u.text += delta; return; }
    this.flush();
    this.buf.user = { ts: new Date().toISOString(), id: id || 'u' + Date.now().toString(36), text: String(delta || '') };
  }
  userId(id, agentId) { if (id && agentId && id !== agentId) this._append({ t: 'user_id', ts: new Date().toISOString(), id, agentId }); }
  text(delta) { if (this.paused) return; this.buf.text += delta; if (this.buf.text.length > 16000) this._flush('text'); }
  thinking(delta) { if (this.paused) return; this.buf.thinking += delta; if (this.buf.thinking.length > 16000) this._flush('thinking'); }
  tool(rec) { this.flush(); this._append({ t: 'tool', ts: new Date().toISOString(), status: 'running', ...rec }); }
  toolUpdate(rec) { this._append({ t: 'tool_update', ts: new Date().toISOString(), ...rec }); }
  todos(list) { this._append({ t: 'todos', ts: new Date().toISOString(), todos: list }); }
  usage(u) { this._append({ t: 'usage', ts: new Date().toISOString(), ...u }); }
  usageTotal(u) { this._append({ t: 'usage_total', ts: new Date().toISOString(), ...u }); }
  meta(m) { this._append({ t: 'meta', ts: new Date().toISOString(), ...m }); }
  turnEnd(stopReason = null) { this.flush(); this._append({ t: 'turn_end', ts: new Date().toISOString(), stopReason }); }
  error(message) { this.flush(); this._append({ t: 'error', ts: new Date().toISOString(), message: String(message || '') }); }
  notice(message) { this.flush(); this._append({ t: 'notice', ts: new Date().toISOString(), message: String(message || '') }); }
  flush() { this._flush(); }
}

function openJournal(providerId, sessionId, header = {}, root = journalRoot()) {
  const file = journalFile(providerId, sessionId, root);
  if (!file) return null;
  return new JournalWriter(file, { id: sessionId, provider: providerId, ...header });
}

// ── Reader (memoised on mtime:size) ──────────────────────────────────────────────────────────────
const cache = new Map();

function readJournal(file) {
  const st = statSafe(file);
  if (!st || !st.isFile()) return null;
  const key = st.mtimeMs + ':' + st.size;
  const c = cache.get(file);
  if (c && c.key === key) return c;
  let header = null;
  const records = [];
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let r;
      try { r = JSON.parse(line); } catch (_) { continue; }
      if (!header && r.t === 'session') { header = r; continue; }
      if (r && r.t) records.push(r);
    }
  } catch (_) { return null; }
  if (!header) return null;
  const out = { key, file, header, records };
  cache.set(file, out);
  return out;
}

// Tool records merged with their updates, by id.
function mergedTools(records) {
  const byId = new Map();
  for (const r of records) {
    if (r.t === 'tool' && r.id) byId.set(r.id, { ...r });
    else if (r.t === 'tool_update' && r.id) {
      const cur = byId.get(r.id) || { t: 'tool', id: r.id, name: r.title || 'tool', ts: r.ts };
      for (const k of ['status', 'output', 'rawOutput', 'error', 'input', 'title', 'diffs', 'name', 'meta']) if (r[k] !== undefined) cur[k] = r[k];
      cur.endTs = r.ts;
      byId.set(r.id, cur);
    }
  }
  return byId;
}

// Journal user id -> the agent's own id, from `user_id` records (latest wins).
function agentUserIds(records) {
  const m = new Map();
  for (const r of records) if (r.t === 'user_id' && r.id && r.agentId) m.set(r.id, r.agentId);
  return m;
}

function toolDiff(tool) {
  const diffs = Array.isArray(tool.diffs) ? tool.diffs.filter((d) => d && d.path) : [];
  if (diffs.length) {
    const d0 = diffs[0];
    if (diffs.length === 1 && (d0.oldText == null || d0.oldText === '')) {
      return toolDiffOps('Write', { file_path: d0.path, content: d0.newText || '' });
    }
    return toolDiffOps('MultiEdit', {
      file_path: d0.path,
      edits: diffs.filter((d) => d.path === d0.path).map((d) => ({ old_string: d.oldText || '', new_string: d.newText || '' })),
    });
  }
  return null;
}

const TOTAL_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite', 'cost'];

// Adds one usage amount (tokens, cost) to the summary and its day.
function addUsage(s, ts, k, cost, turn) {
  s.usage.input += k.inp; s.usage.output += k.out; s.usage.cacheCreate += k.cc; s.usage.cacheRead += k.cr;
  s.cost += cost;
  const day = String(ts || '').slice(0, 10) || 'unknown';
  const d = (s.byDay[day] = s.byDay[day] || { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, cost: 0, turns: 0 });
  d.input += k.inp; d.output += k.out; d.cacheCreate += k.cc; d.cacheRead += k.cr; d.cost += cost;
  if (turn) d.turns++;
}

const statusOf = (s) => (s === 'completed' || s === 'done' ? 'done' : (s === 'failed' || s === 'error' ? 'error' : 'running'));

// Summary in the scan shape (blankSummary), `provider` from the header (or the folder name).
// Tokens the agent did not price take the provider's `prices`, else stay unpriced (no Opus guess).
function summarize(read, fallbackProvider = null, { prices = null } = {}) {
  const price = { prices, guess: false };
  const { header, records, file } = read;
  const s = blankSummary(header.id || path.basename(file).replace(/\.jsonl$/, ''), file);
  s.provider = header.provider || fallbackProvider;
  s.engine = header.engine || null;
  s.dir = path.dirname(file);
  if (header.cwd) { s.project = header.cwd; s.projectName = path.basename(header.cwd); }
  s.startTs = header.ts || null;
  let lastTs = s.startTs;
  let title = header.title || null;
  let model = header.model || null;
  const prRaw = [];
  const issueRaw = [];
  // Running totals: each record adds its delta from the previous one; a counter that went down
  // restarted (a new agent process), so it counts in full.
  const prevTotal = {};
  const agentCost = records.some((r) => r.t === 'usage_total' && typeof r.cost === 'number');
  let ctxWindow = null;
  for (const r of records) {
    if (r.ts && (!lastTs || r.ts > lastTs)) lastTs = r.ts;
    if (r.t === 'user') {
      const t = cleanPrompt(String(r.text || ''));
      if (t) { s.userPrompts++; if (!s.firstPrompt) s.firstPrompt = t; s.lastPrompt = t; }
      for (const m of String(r.text || '').matchAll(PR_URL_RE)) prRaw.push(m[0]);
      for (const m of String(r.text || '').matchAll(ISSUE_URL_RE)) issueRaw.push(m[0]);
    } else if (r.t === 'text') {
      const t = cleanPrompt(String(r.text || ''));
      if (t) s.lastReply = t;
      for (const m of String(r.text || '').matchAll(PR_URL_RE)) prRaw.push(m[0]);
      for (const m of String(r.text || '').matchAll(ISSUE_URL_RE)) issueRaw.push(m[0]);
    } else if (r.t === 'turn_end') {
      s.assistantTurns++;
    } else if (r.t === 'tool') {
      const name = String(r.name || 'tool');
      s.tools[name] = (s.tools[name] || 0) + 1;
    } else if (r.t === 'meta') {
      if (r.title) title = r.title;
      if (r.model) model = r.model;
    } else if (r.t === 'usage') {
      const ua = {
        input_tokens: r.input || 0, output_tokens: r.output || 0,
        cache_creation_input_tokens: r.cacheWrite || 0, cache_read_input_tokens: r.cacheRead || 0,
      };
      const k = costForUsage(ua, model || '', price);
      addUsage(s, r.ts, k, typeof r.cost === 'number' ? r.cost : (r.input || r.output ? k.total : 0), true);
      if (r.contextWindow) ctxWindow = r.contextWindow;
      const ctx = r.contextTokens || (r.input || 0) + (r.cacheRead || 0) + (r.cacheWrite || 0);
      if (ctx) s.lastUsage = { ts: r.ts || null, contextTokens: ctx, ttl: null, contextWindow: r.contextWindow || ctxWindow };
    } else if (r.t === 'usage_total') {
      const d = {};
      for (const key of TOTAL_KEYS) {
        const v = r[key];
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        const prev = prevTotal[key] || 0;
        d[key] = v >= prev ? v - prev : v;
        prevTotal[key] = v;
      }
      const tokens = ['input', 'output', 'cacheRead', 'cacheWrite'].some((key) => key in d);
      const k = costForUsage({
        input_tokens: d.input || 0, output_tokens: d.output || 0,
        cache_creation_input_tokens: d.cacheWrite || 0, cache_read_input_tokens: d.cacheRead || 0,
      }, model || '', price);
      addUsage(s, r.ts, k, agentCost ? (d.cost || 0) : (tokens ? k.total : 0), tokens);
      if (r.contextWindow) ctxWindow = r.contextWindow;
      if (r.contextTokens) s.lastUsage = { ts: r.ts || null, contextTokens: r.contextTokens, ttl: null, contextWindow: r.contextWindow || ctxWindow };
    }
  }
  s.lastTs = lastTs || s.startTs;
  s.model = model;
  s.title = title || truncTitle(s.firstPrompt, 80) || '(untitled)';
  s.prLinks = [...new Set(prRaw.reverse())].slice(0, 12);
  s.issueLinks = [...new Set(issueRaw.reverse())].slice(0, 12);
  return s;
}

// Every journaled session of the given providers (all providers when `ids` is null).
function scanJournal(ids = null, root = journalRoot(), opts = {}) {
  const out = [];
  for (const dir of readdirSafe(root)) {
    if (ids && !ids.includes(dir)) continue;
    const sub = path.join(root, dir);
    if (!statSafe(sub)?.isDirectory()) continue;
    for (const f of readdirSafe(sub)) {
      if (!f.endsWith('.jsonl')) continue;
      const read = readJournal(path.join(sub, f));
      if (!read) continue;
      try { out.push(summarize(read, dir, opts)); } catch (_) { /* unreadable: skipped */ }
    }
  }
  out.sort((a, b) => String(b.lastTs || '').localeCompare(String(a.lastTs || '')));
  return out;
}

// Conversation, same message shape as conversationOf / buildPiConversation.
function journalConversation(file) {
  const read = readJournal(file);
  if (!read) return [];
  const tools = mergedTools(read.records);
  const agentIds = agentUserIds(read.records);
  const msgs = [];
  let cur = null;
  const assistant = (ts) => {
    if (!cur) {
      cur = { role: 'assistant', ts, text: '', tools: [], parts: [] };
      msgs.push(cur);
    }
    return cur;
  };
  for (const r of read.records) {
    if (r.t === 'user') {
      cur = null;
      const text = String(r.text || '');
      if (!text.trim()) continue;
      msgs.push({ role: 'user', ts: r.ts, text: text.slice(0, 200000), tools: [], parts: [{ type: 'text', text }], forkUuid: agentIds.get(r.id) || r.id || undefined });
    } else if (r.t === 'text' && r.text) {
      const a = assistant(r.ts);
      a.text += (a.text ? '\n' : '') + r.text;
      a.parts.push({ type: 'text', text: r.text });
    } else if (r.t === 'thinking' && r.text && r.text.trim()) {
      const a = assistant(r.ts);
      a.thinking = (a.thinking ? a.thinking + '\n' : '') + r.text;
      a.parts.push({ type: 'thinking', text: r.text.trim() });
    } else if (r.t === 'tool') {
      const m = tools.get(r.id) || r;
      const input = m.input && typeof m.input === 'object' ? m.input : {};
      const tool = {
        id: m.id || null,
        name: m.name || 'tool',
        detail: m.title || toolDetail(input),
        inputText: toolInputText(input),
        result: m.output != null ? String(m.output).slice(0, 4000) : null,
        output: m.output != null ? String(m.output).slice(0, 4000) : null,
        status: statusOf(m.status),
        input,
        diff: toolDiff(m) || undefined,
      };
      const a = assistant(r.ts);
      a.tools.push(tool);
      // An ACP tool's `name` is its kind (`other`, `execute`…): the agent's title carries the real name.
      const show = toolShowWork(m.title, input, read.header.cwd || null) || toolShowWork(tool.name, input, read.header.cwd || null);
      a.parts.push({ type: 'tool', tool, diff: tool.diff, result: tool.result, show, quest: toolSideQuest(tool.name, input, null) });
    } else if (r.t === 'error' || r.t === 'notice') {
      // The raw text stays in the journal; the conversation gets one plain line (cf. turnErrors.js).
      const a = assistant(r.ts);
      const line = (r.t === 'error' ? '⚠ ' : '↻ ') + errorSummary(r.message);
      a.parts.push({ type: 'text', text: line });
      a.text += (a.text ? '\n' : '') + line;
    } else if (r.t === 'turn_end') {
      cur = null;
    }
  }
  return msgs.filter((m) => m.role === 'user' || m.text || m.tools.length || m.thinking);
}

function journalTrace(file) {
  const read = readJournal(file);
  if (!read) return { turns: [] };
  const tools = mergedTools(read.records);
  const ms = (v) => { const t = Date.parse(v || ''); return Number.isFinite(t) ? t : 0; };
  const turns = [];
  let cur = null;
  for (const r of read.records) {
    if (r.t === 'user') {
      cur = { prompt: String(r.text || '').replace(/\s+/g, ' ').slice(0, 160), start: ms(r.ts), end: null, spans: [] };
      turns.push(cur);
    } else if (r.t === 'tool' && cur) {
      const m = tools.get(r.id) || r;
      cur.spans.push({ id: r.id, name: m.name || 'tool', detail: m.title || toolDetail(m.input), start: ms(r.ts), end: m.endTs ? ms(m.endTs) : null, error: statusOf(m.status) === 'error' });
      cur.end = ms(m.endTs || r.ts);
    } else if (cur && (r.t === 'text' || r.t === 'turn_end')) {
      cur.end = ms(r.ts);
    }
  }
  return { turns };
}

function journalToolDetail(file, toolId) {
  const read = readJournal(file);
  if (!read) return null;
  const m = mergedTools(read.records).get(toolId);
  if (!m) return null;
  return { input: toolInputText(m.input || {}), result: m.output != null ? String(m.output) : null, error: statusOf(m.status) === 'error' };
}

function journalMessageText(file, id) {
  const read = readJournal(file);
  if (!read) return null;
  const agentIds = agentUserIds(read.records);
  const r = read.records.find((x) => x.t === 'user' && (x.id === id || agentIds.get(x.id) === id));
  return r ? String(r.text || '') : null;
}

// Latest todo list ({ todos, ts }, the shape of todos.js latestTodos), or null.
function journalTodos(file) {
  const read = readJournal(file);
  if (!read) return null;
  for (let i = read.records.length - 1; i >= 0; i--) {
    const r = read.records[i];
    if (r.t !== 'todos' || !Array.isArray(r.todos)) continue;
    return {
      ts: r.ts,
      todos: r.todos.map((t) => ({
        content: String(t.content || ''),
        status: t.status === 'completed' || t.status === 'in_progress' ? t.status : 'pending',
        activeForm: String(t.content || ''),
      })),
    };
  }
  return null;
}

// Context gauge from the last usage record that carried a window.
function journalContext(s) {
  const u = s && s.lastUsage;
  if (!u || !u.contextTokens || !u.contextWindow) return null;
  return { pct: Math.min(100, (u.contextTokens / u.contextWindow) * 100), size: u.contextTokens, contextWindow: u.contextWindow };
}

// Paths the session's tools touched (allowlist of /api/user-file).
function journalToolPaths(file) {
  const read = readJournal(file);
  if (!read) return [];
  const cwd = read.header.cwd || '';
  const out = new Set();
  for (const m of mergedTools(read.records).values()) {
    const p = m.input && (m.input.path || m.input.file_path);
    if (typeof p === 'string' && p) out.add(path.isAbsolute(p) ? p : path.resolve(cwd, p));
    for (const d of Array.isArray(m.diffs) ? m.diffs : []) if (d && typeof d.path === 'string') out.add(path.isAbsolute(d.path) ? d.path : path.resolve(cwd, d.path));
    for (const p of [...showToolPaths(m.title, m.input, cwd), ...showToolPaths(m.name, m.input, cwd)]) out.add(p);
  }
  return [...out];
}

// Images a tool read or wrote, in the shape of server/screenshots.js: newest first, still on disk.
const SHOT_EXT = /\.(png|jpe?g|webp|gif)$/i;
const MAX_SHOTS = 40;
const MAX_SHOT_BYTES = 25 * 1024 * 1024;
function journalScreenshots(file) {
  const read = readJournal(file);
  if (!read) return [];
  const cwd = read.header.cwd || '';
  const seen = new Map(); // path -> ts of its last use
  for (const m of mergedTools(read.records).values()) {
    const p = m.input && (m.input.path || m.input.file_path);
    if (typeof p !== 'string' || !SHOT_EXT.test(p)) continue;
    seen.set(path.isAbsolute(p) ? p : path.resolve(cwd, p), m.ts || null);
  }
  const out = [];
  for (const [abs, ts] of seen) {
    const st = statSafe(abs);
    if (!st || !st.isFile() || st.size > MAX_SHOT_BYTES) continue;
    out.push({ path: abs, name: path.basename(abs), ts, mtime: st.mtimeMs, size: st.size });
  }
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, MAX_SHOTS);
}

// The diffs of journaled tool calls as per-file ops, the shape of scanOps in server/changes.js. A
// diff without old text creates the file.
function journalFileOps(file) {
  const byFile = new Map();
  const read = readJournal(file);
  if (!read) return byFile;
  const cwd = read.header.cwd || '';
  for (const m of mergedTools(read.records).values()) {
    const ts = m.endTs || m.ts || null;
    for (const d of Array.isArray(m.diffs) ? m.diffs : []) {
      if (!d || typeof d.path !== 'string' || !d.path) continue;
      const fp = path.isAbsolute(d.path) ? d.path : path.resolve(cwd, d.path);
      const op = d.oldText == null || d.oldText === ''
        ? { kind: 'write', content: String(d.newText || ''), ts }
        : { kind: 'edit', old: String(d.oldText), new: String(d.newText || ''), all: false, ts };
      const entry = byFile.get(fp) || { file: fp, name: path.basename(fp), tool: m.name || 'tool', ops: [], count: 0, lastTs: null };
      entry.ops.push(op);
      entry.count++;
      if (ts && (!entry.lastTs || ts > entry.lastTs)) entry.lastTs = ts;
      byFile.set(fp, entry);
    }
  }
  return byFile;
}

// One tool call as recorded: { name, input, result }, or null.
function journalToolCall(file, toolId) {
  const read = readJournal(file);
  const m = read ? mergedTools(read.records).get(toolId) : null;
  return m ? { name: m.name || 'tool', input: m.input && typeof m.input === 'object' ? m.input : {}, result: m.output != null ? String(m.output) : null } : null;
}

const msBetween = (a, b) => { const x = Date.parse(a || ''), y = Date.parse(b || ''); return Number.isFinite(x) && Number.isFinite(y) ? Math.max(0, y - x) : null; };

// Sub-agent calls in the shape of server/subagents.js. `extract(tool)` recognises one and returns
// { agent, task, childSessionId, turns, response }, or null.
function journalSubagents(file, extract) {
  const read = typeof extract === 'function' ? readJournal(file) : null;
  if (!read) return [];
  const out = [];
  for (const m of mergedTools(read.records).values()) {
    const sa = extract(m);
    if (!sa) continue;
    const done = statusOf(m.status) !== 'running';
    const task = sa.task || m.title || '';
    out.push({
      id: m.id, agentId: null, type: sa.agent, description: task.split('\n')[0].slice(0, 200), prompt: task.slice(0, 12000),
      result: done ? String(sa.response || m.output || '').slice(0, 12000) : null, ts: m.ts || null,
      model: null, totalTokens: null, toolUses: null, turns: sa.turns, durationMs: done ? msBetween(m.ts, m.endTs) : null, cost: null,
      childSessionId: sa.childSessionId, running: !done,
    });
  }
  return out;
}

// Background processes in the shape of server/background.js. `extract(tool)` recognises a process
// call and returns { action: 'start'|'stop'|…, processId, command, status, exitCode }, or null.
const PROC_DONE = /^(exited|completed|stopped|killed|failed|finished|done)$/i;
function journalBackgroundJobs(file, extract) {
  const read = typeof extract === 'function' ? readJournal(file) : null;
  if (!read) return { jobs: [], active: [] };
  const byProc = new Map();
  const jobs = [];
  for (const m of mergedTools(read.records).values()) {
    const p = extract(m);
    if (!p) continue;
    const ts = m.endTs || m.ts || null;
    if (p.action === 'start') {
      const failed = statusOf(m.status) === 'error';
      const j = {
        kind: 'bash', toolUseId: m.id, taskId: p.processId, command: String(p.command || '').slice(0, 2000), description: '',
        startTs: m.ts || null, done: failed, doneReason: failed ? 'failed' : null, doneAt: failed ? ts : null, exitCode: null, outputPath: null,
      };
      jobs.push(j);
      if (p.processId) byProc.set(p.processId, j);
      continue;
    }
    const j = p.processId && byProc.get(p.processId);
    if (!j || j.done) continue;
    if (p.action === 'stop' && statusOf(m.status) === 'done') Object.assign(j, { done: true, doneReason: 'stopped', doneAt: ts, exitCode: p.exitCode });
    else if (p.status && PROC_DONE.test(p.status)) Object.assign(j, { done: true, doneReason: p.status.toLowerCase(), doneAt: ts, exitCode: p.exitCode });
  }
  return { jobs, active: jobs.filter((j) => !j.done) };
}

// The journal's user record ids, in order, with the agent's id when one was recorded.
function journalUserIds(file) {
  const read = readJournal(file);
  if (!read) return [];
  const agentIds = agentUserIds(read.records);
  return read.records.filter((r) => r.t === 'user').map((r) => ({ id: r.id, agentId: agentIds.get(r.id) || null }));
}

// A fork's journal: the source's records (up to the end of the turn of user message `untilId`
// when given) under a new header. Returns the new file, or null.
function journalCopy(file, providerId, newId, { untilId = null, header = {} } = {}, root = journalRoot()) {
  const read = readJournal(file);
  const to = journalFile(providerId, newId, root);
  if (!read || !to || statSafe(to)) return null;
  let recs = read.records;
  if (untilId) {
    const agentIds = agentUserIds(recs);
    const at = recs.findIndex((r) => r.t === 'user' && (r.id === untilId || agentIds.get(r.id) === untilId));
    if (at < 0) return null;
    const next = recs.findIndex((r, i) => i > at && r.t === 'user');
    if (next >= 0) recs = recs.slice(0, next);
  }
  const head = { ...read.header, ...header, id: newId, provider: providerId, ts: new Date().toISOString() };
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, [head, ...recs].map((r) => JSON.stringify(r)).join('\n') + '\n', { flag: 'wx' });
  return to;
}

// Trash: rename to .trashed (out of the scan), and back.
function journalSetArchived(file, archived) {
  try {
    if (archived) {
      if (!file.endsWith('.jsonl')) return false;
      fs.renameSync(file, file + '.trashed');
    } else {
      if (!file.endsWith('.trashed')) return false;
      fs.renameSync(file, file.slice(0, -'.trashed'.length));
    }
    cache.delete(file);
    return true;
  } catch (_) { return false; }
}

// A trashed journal by session id (for restore), or null. `providerId` limits it to one store.
function findTrashedJournal(id, root = journalRoot(), providerId = null) {
  const sid = safeId(id);
  if (!sid) return null;
  const name = sid.replace(/:/g, '_') + '.jsonl.trashed';
  for (const dir of providerId ? [providerId] : readdirSafe(root)) {
    const f = path.join(root, dir, name);
    if (statSafe(f)) return f;
  }
  return null;
}

// Trashed journals of providers (all when `ids` is null), as summaries with `trashedAt`.
function journalListTrashed(ids = null, root = journalRoot(), opts = {}) {
  const out = [];
  for (const dir of readdirSafe(root)) {
    if (ids && !ids.includes(dir)) continue;
    const sub = path.join(root, dir);
    if (!statSafe(sub)?.isDirectory()) continue;
    for (const f of readdirSafe(sub)) {
      if (!f.endsWith('.jsonl.trashed')) continue;
      const fp = path.join(sub, f);
      const read = readJournal(fp);
      if (!read) continue;
      let sum;
      try { sum = summarize(read, dir, opts); } catch (_) { continue; }
      const st = statSafe(fp);
      out.push({ ...sum, trashedAt: st ? new Date(st.mtimeMs).toISOString() : null });
    }
  }
  return out;
}

// Restores a provider's trashed journal: { from, to }, or null when it is not in its trash.
function journalRestore(providerId, id, root = journalRoot()) {
  const from = findTrashedJournal(id, root, providerId);
  if (!from) return null;
  if (!journalSetArchived(from, false)) throw new Error('could not restore session');
  return { from, to: from.slice(0, -'.trashed'.length) };
}

export {
  journalRoot, journalFile, openJournal, readJournal, scanJournal, summarize as summarizeJournal,
  journalConversation, journalTrace, journalToolDetail, journalMessageText, journalTodos,
  journalContext, journalToolPaths, journalScreenshots, journalFileOps, journalToolCall, journalSetArchived,
  journalSubagents, journalBackgroundJobs, journalUserIds, journalCopy, findTrashedJournal, journalListTrashed, journalRestore, JournalWriter,
};
