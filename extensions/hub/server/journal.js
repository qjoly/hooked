/*
 * The hub's journal of cross-machine calls: every request made through /api/hub/cross/<machine>/…
 * (server/cross.js), by a node with the cross-node grant or by this hub's own agent tools.
 *
 *   { at: ISO, caller: '<machine>/<session>', machine, method, path, status }
 *
 * The path is the pathname only: no query string, and never a request or response body (a prompt
 * or a reply may be private). A ring of the last MAX entries, in memory only (pinned on globalThis
 * so a Vite reload keeps it): a hooked restart empties it.
 */

const MAX = 500;
const J = (globalThis[Symbol.for('hooked.hub.journal')] ??= { entries: [] });

const short = (v, n) => String(v ?? '').slice(0, n);

export function recordCall({ caller, machine, method, path, status, at = Date.now() } = {}) {
  const entry = {
    at: new Date(at).toISOString(),
    caller: short(caller || '-', 160),
    machine: short(machine, 63),
    method: short(method, 8).toUpperCase(),
    path: short(String(path || '').split(/[?#]/)[0], 300),
    status: Number(status) || 0,
  };
  J.entries.push(entry);
  if (J.entries.length > MAX) J.entries.splice(0, J.entries.length - MAX);
  return entry;
}

// Newest first, at most `limit`.
export function listJournal(limit = MAX) {
  const n = Math.max(0, Math.min(MAX, Number(limit) || MAX));
  return J.entries.slice(-n).reverse();
}

export function clearJournal() {
  J.entries.length = 0;
}

export const JOURNAL_MAX = MAX;
