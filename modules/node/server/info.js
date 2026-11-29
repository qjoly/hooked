/*
 * This machine as a hub sees it (GET /api/node/info): { id, label, version, role, hub }.
 *   - id: the node id announced to the hub (hub.json / HOOKED_NODE_ID), else the lowercase hostname;
 *   - label: the hostname as is;
 *   - version: hooked's version (package.json), so a hub can refuse an incompatible node;
 *   - role: 'hub' when this instance runs the hub module too, else 'node';
 *   - hub: the tunnel to the hub, { url, status, lastContact }, null when no hub is configured.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { modulesDir, moduleEnabled } from '#server/moduleState.js';

let version;
// hooked's version, read once from the repo's package.json (next to modules/), null if not found.
export function hookedVersion() {
  if (version !== undefined) return version;
  version = null;
  const dir = modulesDir();
  for (const file of [dir && path.join(dir, '..', 'package.json'), path.join(process.cwd(), 'package.json')]) {
    if (!file) continue;
    try { version = JSON.parse(fs.readFileSync(file, 'utf8')).version || null; break; } catch (_) { /* next */ }
  }
  return version;
}

// Pure: the info object from its inputs (tests pass them, the API reads the machine).
export function buildNodeInfo({ hostname, version, hubOn = false, hub = null, nodeId = null }) {
  const host = String(hostname || 'localhost');
  return { id: nodeId || host.toLowerCase(), label: host, version: version || null, role: hubOn ? 'hub' : 'node', hub };
}

export function nodeInfo(hub = null, nodeId = null) {
  return buildNodeInfo({ hostname: os.hostname(), version: hookedVersion(), hubOn: moduleEnabled('hub'), hub, nodeId });
}
