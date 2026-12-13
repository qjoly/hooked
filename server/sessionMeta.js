/*
 * Per-session Deck metadata persisted server-side (session-meta.json in HOOKED_DIR), shared
 * across browsers — the data model behind the redesign's decision queue (PR #74). Previously
 * this state lived per-browser in localStorage ('hooked.ui'.archived + 'hooked.snooze').
 * Shape: { [sessionId]: { archived?: true, snoozeUntil?: epochMs, name?: string, groupOf?: id,
 * groupParent?: id, groupAt?: epochMs, groupName?: string, folder?: id, incognito?: true, sideQuests?: { [toolUseId]: state },
 * worktrees?: [absolute path] } }. The server always re-normalizes:
 * expired snoozes are pruned, empty entries dropped — the file only keeps meaningful facts, and
 * this layer is the source of truth.
 *
 * Session groups: every session belongs to exactly one group. A lone session is an IMPLICIT
 * one-member group (nothing stored). A group is identified by its MOTHER session: each child
 * carries `groupOf: <motherId>` (+ `groupAt`, its join time, which orders the children), and the
 * mother may carry a custom `groupName`. `groupOf` always points at the top mother (chains are
 * flattened on read, cycles dropped), so clients that only know `groupOf` see a flat group.
 * Groups nest without a depth limit through `groupParent`: a child's direct parent, set only when
 * it is another member of the group (absent = child of the mother).
 * Sidebar folders (folders.js) hold whole groups: only the mother carries `folder`.
 *
 * Attached worktrees: linked git worktrees the user attached to a session from the Review lens, to
 * review them in its Worktree scope next to (or instead of) the one the session runs in. The route
 * checks that a path is a linked worktree before attaching it; this layer only keeps the shape.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HOOKED_DIR } from './config.js';

const SESSION_META_FILE = path.join(HOOKED_DIR, 'session-meta.json');
// A snooze can't be pushed further than this (anti-abuse bound on client payloads).
const MAX_SNOOZE_MS = 30 * 24 * 3600_000; // 30 days
const MAX_NAME = 120;
const MAX_SIDE_QUESTS = 100;
const SIDE_QUEST_STATE = /^(dismissed|started(:[\w-]{1,100})?)$/;
const MAX_WORKTREES = 20;
const MAX_PATH = 4096;

// { [tool call id]: 'dismissed' | 'started' | 'started:<session id>' } of the Side quests extension.
function cleanSideQuests(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = Object.entries(raw)
    .filter(([k, v]) => k && k.length <= 200 && typeof v === 'string' && SIDE_QUEST_STATE.test(v))
    .slice(-MAX_SIDE_QUESTS);
  return out.length ? Object.fromEntries(out) : null;
}

function cleanWorktrees(raw) {
  if (!Array.isArray(raw)) return null;
  const paths = raw.filter((p) => typeof p === 'string' && p.length <= MAX_PATH && path.isAbsolute(p));
  const out = [...new Set(paths)].slice(-MAX_WORKTREES);
  return out.length ? out : null;
}

// Normalizes one session's metadata. Returns null when nothing meaningful remains
// (not archived, snooze absent/expired) so the entry gets dropped from the file.
function cleanEntry(raw, now) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  if (o.archived === true) out.archived = true;
  // Incognito: the session was created while the dashboard was in incognito mode. The UI hides
  // everything else when that mode is on (screen sharing) — the flag lives here, not in the
  // browser, so the set survives a reload and follows the session across browsers.
  if (o.incognito === true) out.incognito = true;
  const until = Number(o.snoozeUntil);
  if (Number.isFinite(until) && until > now) out.snoozeUntil = Math.min(until, now + MAX_SNOOZE_MS);
  if (typeof o.groupOf === 'string' && o.groupOf) {
    out.groupOf = o.groupOf;
    const at = Number(o.groupAt);
    out.groupAt = Number.isFinite(at) ? at : 0;
    if (typeof o.groupParent === 'string' && o.groupParent) out.groupParent = o.groupParent;
  }
  // The name the user gave the session: the session list serves it as its title.
  if (typeof o.name === 'string' && o.name.trim()) out.name = o.name.trim().slice(0, MAX_NAME);
  if (typeof o.groupName === 'string' && o.groupName.trim()) out.groupName = o.groupName.trim().slice(0, MAX_NAME);
  if (typeof o.folder === 'string' && o.folder) out.folder = o.folder;
  const quests = cleanSideQuests(o.sideQuests);
  if (quests) out.sideQuests = quests;
  const worktrees = cleanWorktrees(o.worktrees);
  if (worktrees) out.worktrees = worktrees;
  return Object.keys(out).length ? out : null;
}

// Follows `groupOf` up to the mother. Returns null on a cycle.
function rootOf(map, id) {
  const seen = new Set();
  let cur = id;
  while (map[cur] && map[cur].groupOf) {
    if (seen.has(cur)) return null;
    seen.add(cur);
    cur = map[cur].groupOf;
  }
  return cur;
}

const parentOf = (map, id) => map[id] && (map[id].groupParent || map[id].groupOf);

// True when `id` sits under `ancestor` (or is it).
function isUnder(map, id, ancestor) {
  const seen = new Set();
  for (let cur = id; cur && !seen.has(cur); cur = parentOf(map, cur)) {
    if (cur === ancestor) return true;
    seen.add(cur);
  }
  return false;
}

// Flattens chains (a child of a child joins the top mother, its link kept as `groupParent`) and
// drops self-links, cycles and parents outside the group.
function flattenGroups(map) {
  const roots = {};
  for (const id of Object.keys(map)) if (map[id].groupOf) roots[id] = rootOf(map, id);
  for (const [id, root] of Object.entries(roots)) {
    const e = map[id];
    if (!root || root === id) { delete e.groupOf; delete e.groupAt; delete e.groupParent; }
    else {
      if (!e.groupParent && e.groupOf !== root) e.groupParent = e.groupOf;
      e.groupOf = root;
    }
    if (!Object.keys(e).length) delete map[id];
  }
  for (const e of Object.values(map)) {
    const p = e.groupParent;
    if (!p) continue;
    if (p === e.groupOf || map[p]?.groupOf !== e.groupOf) delete e.groupParent;
  }
  // A parent cycle never reaches the mother: cutting one link per loop re-roots it under her.
  for (const e of Object.values(map)) {
    if (e.groupParent && !isUnder(map, e.groupParent, e.groupOf)) delete e.groupParent;
  }
  return map;
}

// Brings an arbitrary map (file or client payload) back to a safe, minimal
// { [sessionId]: { archived?, snoozeUntil? } } — expired/empty entries removed.
function sanitize(raw, now = Date.now()) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const [id, entry] of Object.entries(o)) {
    if (typeof id !== 'string' || !id) continue;
    const clean = cleanEntry(entry, now);
    if (clean) out[id] = clean;
  }
  return flattenGroups(out);
}

// Reads the full map (empty when the file is absent/unreadable). No cache: the file is
// small and rarely read (page load + occasional edits), same trade-off as tags.json.
function readSessionMeta() {
  try {
    return sanitize(JSON.parse(fs.readFileSync(SESSION_META_FILE, 'utf8')));
  } catch (_) {
    return {};
  }
}

// Writes the full map (validated), returns what was persisted.
function writeSessionMeta(map) {
  const clean = sanitize(map);
  try {
    fs.mkdirSync(HOOKED_DIR, { recursive: true });
    fs.writeFileSync(SESSION_META_FILE, JSON.stringify(clean, null, 2) + '\n');
  } catch (e) {
    throw new Error('session-meta.json write failed: ' + (e.message || e));
  }
  return clean;
}

// Merges a patch ({ archived?, snoozeUntil? }) into one session's entry; returns the full
// updated map. `archived: false`/`snoozeUntil: null` clear the corresponding fact; an entry
// with nothing left is removed.
// Keyed by name and pinned on globalThis: Vite re-executing a listener's module re-registers
// it instead of stacking a second copy.
const ARCHIVE_LISTENERS = Symbol.for('hooked.sessionMeta.archiveListeners');
function onSessionArchived(name, fn) {
  globalThis[ARCHIVE_LISTENERS] ??= new Map();
  globalThis[ARCHIVE_LISTENERS].set(name, fn);
}
function emitArchived(id) {
  for (const fn of globalThis[ARCHIVE_LISTENERS]?.values() || []) {
    try { fn(id); } catch (e) { console.warn('[hooked] archive listener:', e?.message || e); }
  }
}

function setSessionMeta(id, patch) {
  if (typeof id !== 'string' || !id) throw new Error('invalid session id');
  const p = patch && typeof patch === 'object' ? patch : {};
  const map = readSessionMeta();
  const wasArchived = !!map[id]?.archived;
  const merged = { ...map[id] };
  if ('archived' in p) {
    if (p.archived === true) merged.archived = true;
    else delete merged.archived;
  }
  if ('incognito' in p) {
    if (p.incognito === true) merged.incognito = true;
    else delete merged.incognito;
  }
  if ('name' in p) {
    if (typeof p.name === 'string' && p.name.trim()) merged.name = p.name;
    else delete merged.name;
  }
  if ('snoozeUntil' in p) {
    if (p.snoozeUntil == null) delete merged.snoozeUntil;
    else merged.snoozeUntil = p.snoozeUntil;
  }
  if (p.sideQuest && typeof p.sideQuest.key === 'string') {
    merged.sideQuests = { ...merged.sideQuests, [p.sideQuest.key]: p.sideQuest.state };
  }
  const clean = cleanEntry(merged, Date.now());
  if (clean) map[id] = clean;
  else delete map[id];
  const written = writeSessionMeta(map);
  if (!wasArchived && written[id]?.archived) emitArchived(id);
  return written;
}

// ─── Session groups ───────────────────────────────────────────────────────────────────────────
// Each operation reads the map, rewrites the affected entries and persists the whole (sanitized)
// map, which it returns — same contract as setSessionMeta.

const entryOf = (map, id) => (map[id] = map[id] || {});
const childrenOf = (map, motherId) => Object.keys(map)
  .filter((k) => map[k].groupOf === motherId)
  .sort((a, b) => (map[a].groupAt || 0) - (map[b].groupAt || 0));
const descendantsOf = (map, id) => Object.keys(map).filter((k) => k !== id && isUnder(map, k, id));
const checkId = (id) => { if (typeof id !== 'string' || !id) throw new Error('invalid session id'); };

const isIncognitoSession = (id, map = readSessionMeta()) => !!(map[id] && map[id].incognito);

// Mother of `id`'s group (`id` itself for a mother or a lone session).
function groupMotherOf(id, map = readSessionMeta()) {
  return rootOf(map, id) || id;
}

function groupInfo(id, map = readSessionMeta()) {
  const mother = groupMotherOf(id, map);
  const kids = childrenOf(map, mother);
  if (!kids.length) return null;
  return { mother, name: (map[mother] && map[mother].groupName) || null, members: [mother, ...kids] };
}

// Re-homes `id`'s sub-sessions in group `root`, still under `id`, after the members already there.
function carryDescendants(map, id, root, now) {
  descendantsOf(map, id)
    .sort((a, b) => (map[a].groupAt || 0) - (map[b].groupAt || 0))
    .forEach((k, i) => {
      if (!map[k].groupParent) map[k].groupParent = id;
      map[k].groupOf = root;
      map[k].groupAt = now + 1 + i;
    });
}

// Puts `id` under `targetId`, in `targetId`'s group (whose mother stays the mother). `id`'s own
// sub-sessions follow it, so dragging a group onto another merges them. Refused when `targetId`
// is under `id` (that would be a cycle).
function joinGroup(id, targetId) {
  checkId(id); checkId(targetId);
  const map = readSessionMeta();
  if (isUnder(map, targetId, id) || parentOf(map, id) === targetId) return map;
  const mother = rootOf(map, targetId) || targetId;
  const now = Date.now();
  carryDescendants(map, id, mother, now);
  const e = entryOf(map, id);
  e.groupOf = mother;
  e.groupParent = targetId;
  e.groupAt = now;
  delete e.groupName;
  delete e.folder;
  return writeSessionMeta(map);
}

// Takes `id` out of its group, with its sub-sessions: it becomes a mother, or a lone session.
// When `id` is the mother, the oldest child is promoted and inherits the group name.
function leaveGroup(id) {
  checkId(id);
  const map = readSessionMeta();
  const e = map[id];
  if (e && e.groupOf) {
    const folder = map[e.groupOf]?.folder;
    if (folder) e.folder = folder;
    carryDescendants(map, id, id, Date.now());
    delete e.groupOf; delete e.groupAt; delete e.groupParent;
    return writeSessionMeta(map);
  }
  const kids = childrenOf(map, id);
  if (!kids.length) return map;
  const heir = kids.find((k) => !map[k].groupParent);
  const h = entryOf(map, heir);
  delete h.groupOf; delete h.groupAt; delete h.groupParent;
  if (e && e.groupName) { h.groupName = e.groupName; delete e.groupName; }
  if (e && e.folder) h.folder = e.folder;
  for (const k of kids) if (k !== heir) map[k].groupOf = heir;
  return writeSessionMeta(map);
}

// Makes `id` the mother of its group, with its sub-sessions still under it; the former mother
// becomes its first child and keeps the rest of the tree.
function setGroupMother(id) {
  checkId(id);
  const map = readSessionMeta();
  const old = map[id] && map[id].groupOf;
  if (!old) return map;
  const kids = childrenOf(map, old);
  const first = Math.min(...kids.map((k) => map[k].groupAt || 0));
  for (const k of kids) {
    if (k !== id && !map[k].groupParent) map[k].groupParent = old;
    map[k].groupOf = id;
  }
  const e = map[id];
  delete e.groupOf; delete e.groupAt; delete e.groupParent;
  const o = entryOf(map, old);
  if (o.groupName) { e.groupName = o.groupName; delete o.groupName; }
  if (o.folder) { e.folder = o.folder; delete o.folder; }
  o.groupOf = id;
  o.groupAt = first - 1;
  return writeSessionMeta(map);
}

// Renames `id`'s group (stored on its mother); an empty name restores the default.
function renameGroup(id, name) {
  checkId(id);
  const map = readSessionMeta();
  const mother = rootOf(map, id) || id;
  const e = entryOf(map, mother);
  if (typeof name === 'string' && name.trim()) e.groupName = name;
  else delete e.groupName;
  return writeSessionMeta(map);
}

// Puts `id`'s group in a folder, or takes it out (null). A child leaves its group first.
function moveToFolder(id, folderId) {
  checkId(id);
  if (readSessionMeta()[id]?.groupOf) leaveGroup(id);
  const map = readSessionMeta();
  const e = entryOf(map, id);
  if (folderId) e.folder = folderId;
  else delete e.folder;
  return writeSessionMeta(map);
}

function clearFolder(folderId) {
  const map = readSessionMeta();
  for (const e of Object.values(map)) if (e.folder === folderId) delete e.folder;
  return writeSessionMeta(map);
}

// ─── Attached worktrees ───────────────────────────────────────────────────────────────────────

const attachedWorktrees = (id, map = readSessionMeta()) => (map[id] && map[id].worktrees) || [];

// The checkout a review of session `id` reads `file` from (blame, definitions, Claude's threads):
// the attached worktree holding it, else the session's own project.
function reviewCheckoutFor(id, project, file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return project;
  return attachedWorktrees(id).find((w) => file === w || file.startsWith(w + path.sep)) || project;
}

function attachWorktree(id, wtPath) {
  checkId(id);
  const map = readSessionMeta();
  const e = entryOf(map, id);
  e.worktrees = [...(e.worktrees || []), wtPath];
  return writeSessionMeta(map);
}

function detachWorktree(id, wtPath) {
  checkId(id);
  const map = readSessionMeta();
  if (!map[id]) return map;
  map[id].worktrees = attachedWorktrees(id, map).filter((p) => p !== wtPath);
  return writeSessionMeta(map);
}

export {
  SESSION_META_FILE, readSessionMeta, writeSessionMeta, setSessionMeta, onSessionArchived, isIncognitoSession,
  groupMotherOf, groupInfo, joinGroup, leaveGroup, setGroupMother, renameGroup,
  moveToFolder, clearFolder, attachedWorktrees, attachWorktree, detachWorktree, reviewCheckoutFor,
};
