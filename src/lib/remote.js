// Sessions of another machine (multi-machine hub): GET /api/sessions stamps them with `node` (the
// machine's id) and `nodeLabel` (server/sessionSources.js). A session without `node` is local and
// every helper here leaves it alone. Pure, shared by the components.
import { flagOn } from './featureFlags.js';

export const isRemote = (s) => !!s?.node;
export const machineLabel = (s) => (s?.node ? s.nodeLabel || s.node : '');

// May this page drive the session (reply, approve, switch mode or model…)? A local session always;
// a remote one only with multiMachineDrive (V1 is read-only, the hub refuses the writes anyway).
// The machine itself may still refuse a write (its own flag, its hub.json `allow`): the hub's
// answer then names it.
export const canDrive = (s, settings) => !isRemote(s) || flagOn(settings, 'multiMachineDrive');

// What opens a window on the machine that serves it (an editor, Ghostty): only for this machine's
// sessions, whatever the flags.
export const canOpenHere = (s) => !isRemote(s);

export const READ_ONLY_HINT = 'Read-only (V1): this session runs on another machine. Driving it from the hub needs the multiMachineDrive feature flag.';

// The machine of a session id in a list (null: this one, or unknown).
export const nodeOf = (sessions, id) => (sessions || []).find((s) => s.id === id)?.node || null;

// A bulk action over session ids, split by machine: one call per machine, since the hub refuses a
// request naming sessions of several machines. → [{ node: null | id, ids }], this machine first.
export function splitByMachine(ids, sessions) {
  const groups = new Map();
  for (const id of ids || []) {
    const node = nodeOf(sessions, id);
    if (!groups.has(node)) groups.set(node, []);
    groups.get(node).push(id);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === null ? -1 : b === null ? 1 : String(a).localeCompare(String(b))))
    .map(([node, list]) => ({ node, ids: list }));
}

// The machines a New session can be launched on: this one, then the online machines of the hub.
// Empty (no selector) while the hub has no machine. `nodes`: GET /api/hub/nodes's list.
export function launchMachines(nodes) {
  if (!Array.isArray(nodes) || !nodes.length) return [];
  const online = nodes.filter((n) => n && n.id && n.status === 'online');
  return [{ id: null, label: 'Local' }, ...online.map((n) => ({ id: n.id, label: n.label || n.id }))];
}

// The session a launch on `node` created, once it shows up in the merged list: a session of that
// machine (of this one for node null) in `cwd`, active since `since` (ms). `id`: the session id the
// launch answered, when it did: then only that session.
export function launchedSession(sessions, { node = null, cwd, since, id = null }) {
  if (id) return (sessions || []).find((s) => s.id === id && (s.node || null) === (node || null)) || null;
  return (sessions || [])
    .filter((s) => (s.node || null) === (node || null) && s.project === cwd && s.lastActivity && Date.parse(s.lastActivity) >= since - 2000)
    .sort((a, b) => String(b.lastActivity).localeCompare(String(a.lastActivity)))[0] || null;
}
