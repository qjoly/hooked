/*
 * This machine as a hub sees it (GET /api/node/info): { id, label, version, role, hub }.
 *   - id: the node id announced to the hub (hub.json / HOOKED_NODE_ID), else the lowercase hostname;
 *   - label: the hostname as is;
 *   - version: hooked's version (package.json), so a hub can refuse an incompatible node;
 *   - role: 'hub' when this instance runs the hub extension too, else 'node';
 *   - hub: the tunnel to the hub, { url, status, lastContact }, null when no hub is configured.
 */
import os from 'node:os';
import { core } from './core.js';

// hooked's version (package.json), through the core.
export const hookedVersion = () => core().hookedVersion();

// Pure: the info object from its inputs (tests pass them, the API reads the machine).
export function buildNodeInfo({ hostname, version, hubOn = false, hub = null, nodeId = null }) {
  const host = String(hostname || 'localhost');
  return { id: nodeId || host.toLowerCase(), label: host, version: version || null, role: hubOn ? 'hub' : 'node', hub };
}

export function nodeInfo(hub = null, nodeId = null) {
  return buildNodeInfo({ hostname: os.hostname(), version: hookedVersion(), hubOn: core().extensionActive('hub'), hub, nodeId });
}
