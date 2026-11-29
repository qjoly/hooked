/*
 * The node module's lifecycle (cf. server/modules.js). The core only starts it while the module is
 * on AND the multiMachine feature flag is on (manifest `flag`), and stops it when either goes off.
 *
 * start: read hub.json (+ environment, config.js) and open the tunnel to the hub (tunnel.js). No
 * config: the module stays idle, nothing connects. stop: the tunnel closes, requests in flight are
 * aborted.
 */
import { internalToken } from '#server/auth.js';
import { readSettings } from '#server/settings.js';
import { flagOn } from '#lib/featureFlags.js';
import { loadHubConfig } from './config.js';
import { createTunnelClient } from './tunnel.js';
import { hookedVersion } from './info.js';

// Pinned on globalThis: a Vite re-execution must not open a second tunnel next to the first.
const NODE = (globalThis[Symbol.for('hooked.node')] ??= { running: false, service: false });
NODE.client ??= null;
NODE.key ??= '';

function connect() {
  const r = loadHubConfig();
  if (r.error) console.warn(`[hooked] node: not connecting to a hub: ${r.error}`);
  const key = r.config ? JSON.stringify(r.config) : '';
  if (key === NODE.key && (NODE.client || !key)) return; // unchanged
  disconnect();
  NODE.key = key;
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
    driveOn: () => flagOn(readSettings(), 'multiMachineDrive'),
  });
  NODE.client.start();
}

function disconnect() {
  NODE.client?.stop();
  NODE.client = null;
  NODE.key = '';
  NODE.nodeId = null;
}

// The node id this machine announces to its hub (hub.json / HOOKED_NODE_ID), or null when idle.
export function configuredNodeId() {
  return NODE.running && NODE.client ? NODE.nodeId || null : null;
}

// The tunnel's state for GET /api/node/info: { url, status, lastContact }, or null when idle.
export function hubState() {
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
