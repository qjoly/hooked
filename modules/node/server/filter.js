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
 *   - some writes are never relayed, whatever `allow` says: what configures or runs code on this
 *     machine, or acts with its identities (settings, MCP servers, plugins, providers, profiles and
 *     accounts, hooked's own git checkout, GitHub, Grafana, a Claude Code upgrade). Scheduled and
 *     pipelined sessions (cron, flows) count as launches.
 */

import { DROP_REQUEST_HEADERS, DROP_RESPONSE_HEADERS } from '#server/relayPolicy.js';

const SAFE = new Set(['GET', 'HEAD']);
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
// Never reachable from the hub, whatever the method: the hub's own routes, this node's link to its
// hub (an upstream call would leave under this node's name and grants), and the credentials.
const BLOCKED = ['/api/hub', '/api/node', '/api/auth'];
// Writes never relayed (reads stay allowed: the hub's pickers show them). See the header comment.
const WRITE_BLOCKED = [
  '/api/settings', '/api/mcp', '/api/plugins', '/api/providers', '/api/profiles', '/api/account',
  '/api/git', '/api/github', '/api/grafana', '/api/warmup', '/api/digest', '/api/restore',
  '/api/pick-folder', '/api/open-editor', '/api/open-ghostty', '/api/modules', '/api/remote-control',
];
const GUARDED = [
  { key: 'terminal', match: (p) => p === '/api/terminal' || p.startsWith('/api/terminal/') || p.startsWith('/api/terminal-') },
  { key: 'runCommand', match: (p) => p === '/api/run-command' || p.startsWith('/api/run-command/') },
  { key: 'launch', match: (p) => ['/api/launch', '/api/cron', '/api/flows'].some((b) => p === b || p.startsWith(b + '/')) },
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
  if (!SAFE.has(m) && under(p, WRITE_BLOCKED)) return refuse(403, 'the hub may not change this node\'s configuration (settings, MCP, plugins, providers, accounts, git, GitHub)');
  for (const g of GUARDED) {
    if (g.match(p) && allow[g.key] !== true) return refuse(403, `this node does not allow ${g.key} from the hub (hub.json allow.${g.key})`);
  }
  if (!SAFE.has(m) && !drive) return refuse(403, 'remote driving is off on this node (feature flag multiMachineDrive)');
  return null;
}

function mentionsBypass(v, depth = 0) {
  if (depth > 8) return false;
  if (v === 'bypassPermissions') return true;
  if (Array.isArray(v)) return v.some((x) => mentionsBypass(x, depth + 1));
  if (v && typeof v === 'object') return Object.values(v).some((x) => mentionsBypass(x, depth + 1));
  return false;
}

// Null, or a refusal for a request body the hub may not send: asking for bypassPermissions while
// allow.bypassPermissions is off, or (path /api/claude) a Claude Code upgrade.
function checkBody(body, { allow = {}, path = '' } = {}) {
  if (!body || !body.length) return null;
  const text = Buffer.from(body).toString('utf8');
  if (cleanPathname(path) === '/api/claude') {
    let action = null;
    try { action = JSON.parse(text)?.action ?? null; } catch (_) { action = null; }
    if (action !== 'restart' && action !== 'move') return refuse(403, 'the hub may only restart or move a session through /api/claude');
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
    if (DROP_REQUEST_HEADERS.has(name) || name.startsWith('x-hooked-')) continue;
    if (typeof v === 'string' || typeof v === 'number') out[name] = String(v);
  }
  return out;
}

// The local response's headers as pairs to relay to the hub.
function responseHeaders(headers) {
  const out = [];
  for (const [k, v] of headers) if (!DROP_RESPONSE_HEADERS.has(k.toLowerCase())) out.push([k, v]);
  return out;
}

export { checkRequest, checkBody, forwardHeaders, responseHeaders, cleanPathname };
