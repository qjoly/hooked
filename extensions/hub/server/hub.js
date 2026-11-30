/*
 * Whether the hub runs (started by server/index.js), and the machines it knows, for the API.
 */
const HUB = (globalThis[Symbol.for('hooked.hub')] ??= { running: false });

export function startHub() { HUB.running = true; }
export function stopHub() { HUB.running = false; }
export function hubRunning() { return HUB.running; }

// The machines as GET /api/hub/nodes lists them: the registry (nodes.js, nodes.json) with each
// machine's state, [{ id, label, mode, status, lastSeen, version, owner? }].
export { listNodes } from './nodes.js';
