/*
 * The hub's state: the nodes it knows. Pinned on globalThis, like the module registry, so a Vite
 * re-execution in `npm run live` does not forget a running hub.
 *
 * Scaffolding: nothing is registered yet. The node registry, the transports and the session
 * sources (server/sessionSources.js: one per connected node) land here.
 */
const HUB = (globalThis[Symbol.for('hooked.hub')] ??= { running: false, service: false, nodes: new Map() });

export function startHub({ service = false } = {}) {
  HUB.running = true;
  HUB.service = !!service;
}

export function stopHub() {
  HUB.running = false;
  // Each node's session source must go with the hub (unregisterSessionSource), once there are some.
  HUB.nodes.clear();
}

export function applyHubSettings(_settings) {
  // Nothing yet: the node list from the settings will be reconciled here.
}

export function hubRunning() {
  return HUB.running;
}

// The nodes as GET /api/hub/nodes lists them: the registry (nodes.js, nodes.json) with each node's
// state, [{ id, label, mode, status, lastSeen, version }].
export { listNodes } from './nodes.js';
