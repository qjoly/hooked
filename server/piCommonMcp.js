/*
 * The common MCP servers (mcp-common.json, cf. server/mcpServers.js) for pi sessions too. Claude
 * gets them through the SDK's `mcpServers`; pi only reads its own mcp.json, so hooked writes them
 * there before a pi launch, in pi's format: a `{ fromEnv: X }` reference becomes `${X}`, which pi
 * resolves from its environment, so no secret lands on disk. A `{ file }` reference has no pi
 * equivalent: that server is skipped with a warning.
 *
 * `hooked-mcp.json` next to it lists the entries hooked wrote, so a server removed from
 * mcp-common.json goes away, and a server the user added to pi under the same name is never
 * overwritten.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadCommonMcp } from './mcpServers.js';

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; } };

function writeJson(file, data, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode });
  fs.renameSync(tmp, file);
}

// A value of mcp-common.json in pi's syntax, or null when pi cannot express it.
function piValue(v) {
  if (typeof v === 'string') return v;
  if (v && typeof v.fromEnv === 'string') return '${' + v.fromEnv + '}';
  return null;
}

function piMap(map) {
  if (!map) return {};
  const out = {};
  for (const [k, v] of Object.entries(map)) {
    const pv = piValue(v);
    if (pv == null) return null;
    out[k] = pv;
  }
  return out;
}

// One normalized server (cf. parseServer) → pi's mcp.json entry, or null.
export function toPiServer(s) {
  if (s.type === 'stdio') {
    const env = piMap(s.env);
    if (env == null) return null;
    return { command: s.command, ...(s.args?.length ? { args: s.args } : {}), ...(Object.keys(env).length ? { env } : {}) };
  }
  const headers = piMap(s.headers);
  if (headers == null) return null;
  return { url: s.url, ...(s.type === 'sse' ? { type: 'sse' } : {}), ...(Object.keys(headers).length ? { headers } : {}) };
}

/**
 * Brings pi's mcp.json in `agentDir` in line with mcp-common.json. → { written, removed, warnings }.
 * Touches nothing when there is nothing to add or remove.
 */
export function syncCommonMcpToPi(agentDir, { file } = {}) {
  const mcpFile = path.join(agentDir, 'mcp.json');
  const markFile = path.join(agentDir, 'hooked-mcp.json');
  const { servers, errors } = loadCommonMcp(file);
  const warnings = [...errors];
  const managed = new Set(readJson(markFile)?.servers || []);
  if (!Object.keys(servers).length && !managed.size) return { written: [], removed: [], warnings };

  const cfg = readJson(mcpFile) || {};
  const own = cfg.mcpServers && typeof cfg.mcpServers === 'object' ? { ...cfg.mcpServers } : {};
  const removed = [];
  for (const name of managed) {
    if (!(name in servers) && name in own) { delete own[name]; removed.push(name); }
  }
  const written = [];
  for (const [name, s] of Object.entries(servers)) {
    if (name in own && !managed.has(name)) { warnings.push(`pi already has its own "${name}" server: left as it is`); continue; }
    const entry = toPiServer(s);
    if (!entry) {
      warnings.push(`server "${name}": a { file } reference has no pi equivalent, skipped for pi`);
      if (managed.has(name)) { delete own[name]; removed.push(name); }
      continue;
    }
    own[name] = entry;
    written.push(name);
  }
  const next = { ...cfg, mcpServers: own };
  if (JSON.stringify(next) !== JSON.stringify(cfg)) writeJson(mcpFile, next, 0o600);
  const marks = [...written].sort();
  if (JSON.stringify(marks) !== JSON.stringify([...managed].sort())) writeJson(markFile, { servers: marks }, 0o644);
  return { written, removed, warnings };
}
