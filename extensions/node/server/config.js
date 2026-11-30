/*
 * The node's hub configuration: hub.json in HOOKED_DIR (mode 0600), overridden by the environment.
 *
 *   { "nodeId": "laptop", "hubUrl": "https://hub.example", "tokenFile": "~/.config/hooked/hub-token",
 *     "tunnel": true, "allow": { "terminal": false, "runCommand": false, "launch": false, "bypassPermissions": false } }
 *
 * Direct mode (optional, `hub-join --direct`): "mode": "direct", "tunnel": false and "hubTokenHash"
 * (sha256 of the token the hub presents when it calls this node). Nothing is dialled; the node
 * recognises the hub's token instead (direct.js).
 *
 *   HOOKED_HUB_URL, HOOKED_NODE_ID, HOOKED_HUB_TOKEN_FILE   override hubUrl, nodeId, tokenFile
 *   HOOKED_NODE_MODE                                          'tunnel' | 'direct' | 'off'
 *   HOOKED_NODE_LOCAL_URL                                     this hooked's own URL (default http://localhost:$PORT)
 *   HOOKED_HUB_CLUSTER_HTTP=1                                 accept plain http to a Kubernetes Service name
 *                                                             (<svc>.<ns>.svc): a Che workspace's hub (the hub extension, Che)
 *
 * No hub URL: the node stays idle. A hub URL that is not https is refused unless its host is
 * loopback: the node token and everything the hub asks for travel over it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { core, hasCore } from './core.js';
// Shared with the enrollment scripts (scripts/hub-*.mjs), which run under plain node.
import { NODE_ID_RE, isLoopbackHost, hubUrlProblem } from '../lib/hubUrl.js';

// In hooked's data dir, where `hub-join` writes it.
const hubFile = () => path.join(core().hookedDir, 'hub.json');
const ALLOW_KEYS = ['terminal', 'runCommand', 'launch', 'bypassPermissions'];
const MODES = ['tunnel', 'direct', 'off'];

const expandHome = (p) => (typeof p === 'string' && p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

function sanitizeAllow(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  return Object.fromEntries(ALLOW_KEYS.map((k) => [k, o[k] === true]));
}

/**
 * Pure: the effective configuration from hub.json's content and the environment.
 *   → { config: { nodeId, hubUrl, token, mode, allow, localUrl } }
 *   | { direct: { nodeId, hubUrl, hubTokenHash, allow } }   direct mode: the hub calls us
 *   | { idle: reason }      nothing to connect to (no config, mode off, direct without hubTokenHash)
 *   | { error: reason }     a config that cannot be used (logged by the caller)
 */
function resolveHubConfig({ file = null, env = {}, readFile = (p) => fs.readFileSync(p, 'utf8'), hostname = os.hostname(), port = hasCore() ? core().port : 4123 } = {}) {
  const f = file && typeof file === 'object' ? file : {};
  const hubUrl = String(env.HOOKED_HUB_URL || f.hubUrl || '').trim().replace(/\/+$/, '');
  let mode = String(env.HOOKED_NODE_MODE || (f.mode === 'direct' || f.tunnel === false ? 'direct' : 'tunnel')).toLowerCase();
  if (!MODES.includes(mode)) return { error: `HOOKED_NODE_MODE "${mode}" is not one of ${MODES.join(', ')}` };
  if (!hubUrl) return { idle: 'no hub configured' };
  if (mode === 'off') return { idle: 'node mode off' };
  // ── direct mode ── the hub calls this node: nothing to dial, a token to recognise.
  if (mode === 'direct') {
    const hubTokenHash = typeof f.hubTokenHash === 'string' ? f.hubTokenHash.trim().toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(hubTokenHash)) return { idle: 'direct mode without hubTokenHash (mise run hub-join --direct writes it)' };
    const nodeId = String(env.HOOKED_NODE_ID || f.nodeId || hostname || '').trim().toLowerCase();
    if (!NODE_ID_RE.test(nodeId)) return { error: `node id "${nodeId}" is invalid (lowercase letters, digits, ".", "_", "-")` };
    return { direct: { nodeId, hubUrl, hubTokenHash, allow: sanitizeAllow(f.allow) } };
  }
  const problem = hubUrlProblem(hubUrl, { cluster: env.HOOKED_HUB_CLUSTER_HTTP === '1' });
  if (problem) return { error: problem };
  const nodeId = String(env.HOOKED_NODE_ID || f.nodeId || hostname || '').trim().toLowerCase();
  if (!NODE_ID_RE.test(nodeId)) return { error: `node id "${nodeId}" is invalid (lowercase letters, digits, ".", "_", "-")` };
  let token = '';
  const tokenFile = expandHome(env.HOOKED_HUB_TOKEN_FILE || f.tokenFile || '');
  if (tokenFile) {
    try { token = String(readFile(tokenFile)).trim(); } catch (e) { return { error: `cannot read the hub token file ${tokenFile}: ${e.code || e.message}` }; }
  } else if (typeof f.token === 'string') token = f.token.trim();
  if (!token) return { error: 'no hub token (hub.json "token" or "tokenFile", or HOOKED_HUB_TOKEN_FILE)' };
  const localUrl = String(env.HOOKED_NODE_LOCAL_URL || f.localUrl || `http://localhost:${env.PORT || port}`).replace(/\/+$/, '');
  return { config: { nodeId, hubUrl, token, mode, allow: sanitizeAllow(f.allow), localUrl } };
}

// hub.json's content, or null when there is none (an unreadable file is an error).
function readHubFile(file = hubFile()) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { file: null }; return { error: `cannot read ${file}: ${e.code || e.message}` }; }
  try { return { file: JSON.parse(raw) }; } catch (e) { return { error: `${file} is not valid JSON: ${e.message}` }; }
}

function loadHubConfig({ env = process.env, file = hubFile() } = {}) {
  const r = readHubFile(file);
  if (r.error) return { error: r.error };
  return resolveHubConfig({ file: r.file, env });
}

export { hubFile, ALLOW_KEYS, isLoopbackHost, hubUrlProblem, sanitizeAllow, resolveHubConfig, readHubFile, loadHubConfig };
