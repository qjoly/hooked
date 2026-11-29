/*
 * The node module's lifecycle (cf. server/modules.js). The core only starts it while the module is
 * on AND the multiMachine feature flag is on (manifest `flag`), and stops it when either goes off.
 *
 * start: read hub.json (+ environment, config.js) and open the tunnel to the hub (tunnel.js). No
 * config: the module stays idle, nothing connects. stop: the tunnel closes, requests in flight are
 * aborted.
 *
 * Direct mode (optional, hub.json "mode": "direct"): nothing is dialled; the module registers the
 * auth verifier 'hub-direct' (direct.js) that recognises the hub's token, and unregisters it on
 * stop or when hub.json changes.
 */
import { internalToken, registerTokenVerifier, unregisterTokenVerifier } from '#server/auth.js';
import { readSettings } from '#server/settings.js';
import { flagOn } from '#lib/featureFlags.js';
import { loadHubConfig } from './config.js';
import { createTunnelClient } from './tunnel.js';
import { hookedVersion } from './info.js';
import { createHubVerifier } from './direct.js';

const DIRECT_VERIFIER = 'hub-direct';
const driveOn = () => flagOn(readSettings(), 'multiMachineDrive');

// Pinned on globalThis: a Vite re-execution must not open a second tunnel next to the first.
const NODE = (globalThis[Symbol.for('hooked.node')] ??= { running: false, service: false });
NODE.client ??= null;
NODE.key ??= '';
NODE.direct ??= null; // direct mode: { hubUrl, lastContact }

function connect() {
  const r = loadHubConfig();
  if (r.error) console.warn(`[hooked] node: not connecting to a hub: ${r.error}`);
  const key = r.config ? JSON.stringify(r.config) : r.direct ? 'direct:' + JSON.stringify(r.direct) : '';
  if (key === NODE.key && (NODE.client || NODE.direct || !key)) return; // unchanged
  disconnect();
  NODE.key = key;
  // ── direct mode ──
  if (r.direct) {
    const d = r.direct;
    NODE.nodeId = d.nodeId;
    NODE.direct = { hubUrl: d.hubUrl, lastContact: null };
    const state = NODE.direct;
    registerTokenVerifier(DIRECT_VERIFIER, createHubVerifier(d, { driveOn, onCall: () => { state.lastContact = Date.now(); } }));
    return;
  }
  if (!r.config) return;
  const c = r.config;
  NODE.nodeId = c.nodeId;
  NODE.client = createTunnelClient({
    hubUrl: c.hubUrl,
    nodeId: c.nodeId,
    token: c.token,
    version: hookedVersion(),
    localUrl: c.localUrl,
    localToken: internalToken,
    allow: c.allow,
    // V1: the hub only reads. Remote driving needs this node's own multiMachineDrive flag.
    driveOn,
  });
  NODE.client.start();
}

function disconnect() {
  NODE.client?.stop();
  NODE.client = null;
  if (NODE.direct) unregisterTokenVerifier(DIRECT_VERIFIER);
  NODE.direct = null;
  NODE.key = '';
  NODE.nodeId = null;
}

// The node id this machine announces to its hub (hub.json / HOOKED_NODE_ID), or null when idle.
export function configuredNodeId() {
  return NODE.running && (NODE.client || NODE.direct) ? NODE.nodeId || null : null;
}

// The tunnel's state for GET /api/node/info: { url, status, lastContact }, or null when idle.
// Direct mode: { url, status: 'direct', mode: 'direct', lastContact } (last time the hub called).
export function hubState() {
  if (NODE.running && NODE.direct) return { url: NODE.direct.hubUrl, status: 'direct', mode: 'direct', lastContact: NODE.direct.lastContact };
  if (!NODE.running || !NODE.client) return null;
  const { url, status, lastContact } = NODE.client.status();
  return { url, status, lastContact };
}

export default {
  start() { NODE.running = true; connect(); },
  stop() { NODE.running = false; disconnect(); },
  // hub.json is re-read on every settings change: a changed config reconnects, an unchanged one stays.
  applySettings() { if (NODE.running) connect(); },
};
