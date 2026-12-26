/*
 * What a hub may ask this node, through the tunnel or directly (direct.js). Pure: both ask before
 * every local request, the tests call it directly.
 *
 *   - only this hooked's API (`/api/…`), never the tunnel itself nor the auth endpoints;
 *   - `allow` (hub.json) opens the risky routes: terminal → /api/terminal*, runCommand →
 *     /api/run-command, launch → /api/launch, bypassPermissions → a body asking for that mode;
 *   - remote driving (any method but GET/HEAD) needs the node's own multiMachineDrive flag (V2);
 *   - never a write that acts on this machine rather than on a session: opening a window or a
 *     native dialog here (editor, Ghostty, folder picker), or changing this hooked's settings (its
 *     feature flags, multiMachineDrive included, are this machine owner's decision);
 *   - bypassPermissions: a body setting that mode (a mode switch `{ id, mode }`, a launch or a fork
 *     `{ permissionMode }`) needs allow.bypassPermissions. A value elsewhere in the body that is
 *     exactly the mode's name counts too (conservative); a prompt that merely mentions it does not.
 *   - a write is relayed only when it acts on a session (WRITE_ALLOWED, or a GUARDED route its
 *     `allow` opens). Anything else is refused whatever `allow` says: what configures or runs code
 *     on this machine or acts with its identities (settings, extensions and their settings, MCP
 *     servers, plugins, providers, profiles and accounts, pi accounts, hooked's own git checkout,
 *     GitHub, a Claude Code upgrade), what opens a window here, and every route that is not listed,
 *     an extension's or a future one's included (extensions/node/test/filterRoutes.test.mjs keeps
 *     the core's routes classified). Forks, scheduled and pipelined sessions (cron, flows) count as
 *     launches, and so does a Bento session a hub hands over (/api/bento/run); auto-approving
 *     escalations counts as bypassPermissions.
 */

import { core } from './core.js';

const SAFE = new Set(['GET', 'HEAD']);
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
// Never reachable from the hub, whatever the method: the hub's own routes, this node's link to its
// hub (an upstream call would leave under this node's name and grants), and the credentials.
const BLOCKED = ['/api/hub', '/api/node', '/api/auth'];
// The writes the hub may relay, besides the GUARDED ones: acting on a session (reading stays open,
// the hub's pickers show this machine's projects and settings). See the header comment.
const WRITE_ALLOWED = [
  '/api/reply', '/api/interrupt', '/api/kill', '/api/mode', '/api/model', '/api/plan', '/api/review',
  '/api/session-meta', '/api/session-schedules', '/api/tags', '/api/upload-image', '/api/upload-file', '/api/delete',
  '/api/resync', '/api/pr-approval', '/api/worktrees', '/api/claude', '/api/session/file-edit',
];
const GUARDED = [
  { key: 'terminal', match: (p) => p === '/api/terminal' || p.startsWith('/api/terminal/') || p.startsWith('/api/terminal-') },
  { key: 'runCommand', match: (p) => p === '/api/run-command' || p.startsWith('/api/run-command/') },
  { key: 'launch', match: (p) => ['/api/launch', '/api/fork', '/api/cron', '/api/flows', '/api/bento/run'].some((b) => p === b || p.startsWith(b + '/')) },
  { key: 'bypassPermissions', match: (p) => p === '/api/auto-approve' },
];
const under = (p, list) => list.some((b) => p === b || p.startsWith(b + '/'));

const refuse = (status, error) => ({ status, error });

// The pathname of a request path, or null when it is not a clean absolute path.
function cleanPathname(p) {
  if (typeof p !== 'string' || !p.startsWith('/') || p.startsWith('//') || p.includes('\\') || /[\0-\x1f\x7f]/.test(p)) return null;
  const raw = p.split(/[?#]/)[0];
  let u;
  try { u = new URL(p, 'http://node.invalid'); } catch (_) { return null; }
  // URL normalises "..", "%2e%2e", "/./": a path that changes under normalisation is refused.
  if (u.pathname !== raw || u.host !== 'node.invalid') return null;
  let decoded;
  try { decoded = decodeURIComponent(raw); } catch (_) { return null; }
  if (decoded.includes('/../') || decoded.endsWith('/..') || decoded.includes('\\')) return null;
  return decoded.toLowerCase();
}

/**
 * Null when the request may go to the local server, else { status, error }.
 *   allow: { terminal, runCommand, launch, bypassPermissions }, drive: the node's multiMachineDrive.
 */
function checkRequest({ method = 'GET', path } = {}, { allow = {}, drive = false } = {}) {
  const m = String(method).toUpperCase();
  if (!METHODS.has(m)) return refuse(405, `method ${m} is not relayed`);
  const p = cleanPathname(path);
  if (!p) return refuse(400, 'invalid path');
  if (p !== '/api' && !p.startsWith('/api/')) return refuse(403, 'only the hooked API is reachable from the hub');
  // Reading this node's info (id, version) is harmless and lets the hub show it.
  const infoRead = p === '/api/node/info' && SAFE.has(m);
  if (under(p, BLOCKED) && !infoRead) return refuse(403, 'this path is not reachable from the hub');
  const guard = GUARDED.find((g) => g.match(p));
  if (guard && allow[guard.key] !== true) return refuse(403, `this node does not allow ${guard.key} from the hub (hub.json allow.${guard.key})`);
  if (!SAFE.has(m) && !drive) return refuse(403, 'remote driving is off on this node (feature flag multiMachineDrive)');
  if (!SAFE.has(m) && !guard && !under(p, WRITE_ALLOWED)) return refuse(403, 'the hub may only act on sessions here, not change this node\'s configuration, accounts or extensions');
  return null;
}

function mentionsBypass(v, depth = 0) {
  if (depth > 8) return false;
  if (v === 'bypassPermissions') return true;
  if (Array.isArray(v)) return v.some((x) => mentionsBypass(x, depth + 1));
  if (v && typeof v === 'object') return Object.values(v).some((x) => mentionsBypass(x, depth + 1));
  return false;
}

// A session's bash mode, as server/agent.js parseBangCommand reads it: `!cmd` runs a command here
// (what allow.runCommand guards), `!!cmd` opens a terminal (allow.terminal). → 'runCommand' |
// 'terminal' | null.
function bangKind(v) {
  if (typeof v !== 'string') return null;
  const m = v.trim().match(/^(!!?)\s*(\S[\s\S]*)$/);
  if (!m) return null;
  const cmd = m[2].trim();
  if (!cmd || cmd.startsWith('!')) return null;
  return m[1] === '!!' ? 'terminal' : 'runCommand';
}

// The texts a write would hand to a session's input, where a leading `!` runs a command: a reply's
// `text` (string or array) and a scheduled prompt (delivered as a reply when it fires).
function sessionInputs(p, parsed) {
  if (!parsed || typeof parsed !== 'object') return [];
  const vals = p === '/api/reply' ? [parsed.text] : p === '/api/session-schedules' ? [parsed.prompt] : [];
  return vals.flatMap((v) => (Array.isArray(v) ? v : [v]));
}

// Null, or a refusal for a request body the hub may not send: asking for bypassPermissions while
// allow.bypassPermissions is off, a reply or scheduled prompt in bash mode (`!cmd`, `!!cmd`) while
// allow.runCommand / allow.terminal is off, or (path /api/claude) a Claude Code upgrade.
function checkBody(body, { allow = {}, path = '' } = {}) {
  if (!body || !body.length) return null;
  const text = Buffer.from(body).toString('utf8');
  const p = cleanPathname(path);
  if (p === '/api/claude') {
    let action = null;
    try { action = JSON.parse(text)?.action ?? null; } catch (_) { action = null; }
    if (action !== 'restart' && action !== 'move') return refuse(403, 'the hub may only restart or move a session through /api/claude');
  }
  if (p === '/api/reply' || p === '/api/session-schedules') {
    let parsed = null;
    try { parsed = JSON.parse(text); } catch (_) { parsed = null; }
    for (const v of sessionInputs(p, parsed)) {
      const key = bangKind(v);
      if (key && allow[key] !== true) return refuse(403, `this node does not allow ${key} from the hub (hub.json allow.${key}): a reply starting with ! runs it`);
    }
  }
  if (allow.bypassPermissions === true) return null;
  if (!text.includes('bypassPermissions')) return null;
  let parsed;
  try { parsed = JSON.parse(text); } catch (_) { parsed = text; }
  return mentionsBypass(parsed) || typeof parsed === 'string'
    ? refuse(403, 'this node does not allow bypassPermissions from the hub (hub.json allow.bypassPermissions)')
    : null;
}

// The hub's request headers as the local request carries them (plain object).
function forwardHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h && typeof h === 'object' ? h : {})) {
    const name = String(k).toLowerCase();
    if (core().DROP_REQUEST_HEADERS.has(name) || name.startsWith('x-hooked-')) continue;
    if (typeof v === 'string' || typeof v === 'number') out[name] = String(v);
  }
  return out;
}

// The local response's headers as pairs to relay to the hub.
function responseHeaders(headers) {
  const out = [];
  for (const [k, v] of headers) if (!core().DROP_RESPONSE_HEADERS.has(k.toLowerCase())) out.push([k, v]);
  return out;
}

export {
  WRITE_ALLOWED, GUARDED, checkRequest, checkBody, forwardHeaders, responseHeaders, cleanPathname };
