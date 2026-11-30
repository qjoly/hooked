// État partagé (runes Svelte 5). Un seul objet réactif partagé entre composants.
// La navigation (vue courante, session ouverte, écran « nouvelle session ») n'est PLUS
// ici : elle est portée par l'URL (routing SvelteKit). Ne restent que les filtres de la
// sidebar, l'état live (SSE), le tick de rafraîchissement et la modale.
import { loadExtensions } from './extensions.svelte.js';
import { floating } from './floating.svelte.js';
import { reloadUserTheme } from './theme.svelte.js';
import { getSessionsFull, connectSSE, getSettings, saveSettings as apiSaveSettings, getTags, saveTags, replaceTags, suggestTags, getSessionMeta, saveSessionMeta, sessionMetaOp, getFolders, folderOp, kill, getAccount, getProviders } from './api.js';
import { setProviderList } from './providers.js';
import { NOTIFY_KINDS, notifyKeyFor, countsForBadge } from './notify.js';
import { isEffectivelyArchived } from './format.js';
import { sessionAfter } from './sidebarSections.js';
import { DEFAULT_HIDDEN_MODELS, DEFAULT_HIDDEN_PI_MODELS } from './models.js';
import { goto } from '$app/navigation';
import { page } from '$app/state';

const LS_KEY = 'hooked.ui';
const persisted = (() => {
  if (typeof localStorage === 'undefined') return {};
  try { return JSON.parse(localStorage.getItem(LS_KEY) || '{}') || {}; } catch { return {}; }
})();

export const ui = $state({
  live: false,               // connexion SSE active ?
  repoFilters: [],
  tagFilters: [],            // tags actifs (transitoire, non persisté) — une session doit porter TOUS ces tags
  hideOld: persisted.hideOld ?? false,
  incognito: persisted.incognito ?? false,  // mode incognito : n'affiche QUE les sessions marquées incognito (screenshare)
  collapsed: persisted.collapsed ?? {}, // { [projet]: true } → groupes repliés dans la sidebar
  pinned: persisted.pinned ?? [],       // [sessionId] → sessions épinglées, remontées en tête de sidebar
  names: persisted.names ?? {},         // { [sessionId]: titre custom } → renommage local (comme les pins)
  tags: {},                             // { [sessionId]: [tag] } → miroir réactif du store serveur (tags.json), chargé au démarrage
  meta: {},                             // { [sessionId]: { archived?, snoozeUntil?, groupOf?, groupAt?, groupName?, folder? } } → miroir réactif du store serveur (session-meta.json)
  folders: [],                          // [{ id, name }] → sidebar folders (folders.json)
  focus: persisted.focus ?? false,      // mode focus : discussion plein écran (header global + sidebar repliés)
  splitCompact: false,                  // (transitoire) split trop étroit → masque les menus latéraux
  toolsOpen: false,                     // (transitoire, off au chargement) déplie l'input/result de tous les outils
  modal: null,               // { type, data } | null
  tick: 0,                   // incrémenté à chaque évènement live → relance les effets
  theme: readTheme(),        // 'system' | 'light' | 'dark' (persisté à part, cf. app.html)
  scheme: readScheme(),      // 'default' | 'legacy' — palette (color-scheme), axe orthogonal au clair/sombre
  corners: readCorners(),    // 'round' | 'sharp' — forme des angles, 3e axe orthogonal
  iface: readInterface(),    // 'full' | 'minimal' — how much chrome the web UI shows, 4th axis
  notify: persisted.notify ?? false,    // notifications navigateur (session finie / en attente de toi)
  diffSplit: persisted.diffSplit ?? false, // render conversation diffs side-by-side (split) instead of unified
  sidebarLayout: persisted.sidebarLayout ?? 'status',
  sortMode: persisted.sortMode ?? 'dynamic',        // sidebar: 'dynamic' | 'alpha' | 'alpha-project' (cf. SORT_MODES)
  sideMenuOpen: persisted.sideMenuOpen ?? true,     // side menu gauche (liste sessions) déplié ? persisté
  sidebarWidth: persisted.sidebarWidth ?? 232,      // largeur (px) du side panel gauche déplié, persistée
  dockWidth: persisted.dockWidth ?? 292,            // largeur (px) du dock droit (lentille Converse), persistée
  termHeight: persisted.termHeight ?? 0,            // hauteur (px) du panneau terminal bas ; 0 = défaut (1/3 de fenêtre)
  dockHidden: persisted.dockHidden ?? false,        // dock droit masqué par l'utilisateur ? persisté
  lastSessionId: persisted.lastSessionId ?? null,   // dernière session ouverte — l'onglet Sessions y revient
  shipFilesWidth: persisted.shipFilesWidth ?? 232,  // largeur (px) du rail « Files » de la lentille Ship, persistée
  shipPanelWidth: persisted.shipPanelWidth ?? 288,  // largeur (px) du panneau « Ready to ship » de la lentille Ship, persistée
  diffRatio: persisted.diffRatio ?? 0.5,            // part (0..1) de la colonne « old » dans un diff side-by-side (barre déplaçable), persistée
  shipDiff: persisted.shipDiff ?? 'split',          // review lenses (Ship / Branch): 'split' | 'unified' — one preference for both
  shipCompact: persisted.shipCompact ?? false,      // review lenses: hide the unchanged context lines
  shipRendered: persisted.shipRendered ?? false,    // review lenses: show markdown files rendered instead of their source
  reviewHidden: persisted.reviewHidden ?? {},       // review lens: { [extension:filter]: true } → the extension filters switched on (Hide tests)
  companion: persisted.companion ?? false,          // dancing companion floating above the UI (Companion.svelte)
  companionPos: persisted.companionPos ?? null,     // { x, y } px of its top-left corner; null = bottom-right corner (never dragged)
});

if (typeof localStorage !== 'undefined') {
  $effect.root(() => {
    $effect(() => {
      const snapshot = { hideOld: ui.hideOld, incognito: ui.incognito, collapsed: ui.collapsed, pinned: ui.pinned, names: ui.names, focus: ui.focus, notify: ui.notify, diffSplit: ui.diffSplit, sidebarLayout: ui.sidebarLayout, sortMode: ui.sortMode, sideMenuOpen: ui.sideMenuOpen, sidebarWidth: ui.sidebarWidth, dockWidth: ui.dockWidth, dockHidden: ui.dockHidden, lastSessionId: ui.lastSessionId, termHeight: ui.termHeight, shipFilesWidth: ui.shipFilesWidth, shipPanelWidth: ui.shipPanelWidth, diffRatio: ui.diffRatio, shipDiff: ui.shipDiff, shipCompact: ui.shipCompact, shipRendered: ui.shipRendered, reviewHidden: ui.reviewHidden, companion: ui.companion, companionPos: ui.companionPos };
      try { localStorage.setItem(LS_KEY, JSON.stringify(snapshot)); } catch {}
    });
  });
}

// épingle / désépingle une session (toggle). Persisté via l'effet ci-dessus.
export function togglePin(id) {
  ui.pinned = ui.pinned.includes(id) ? ui.pinned.filter((x) => x !== id) : [...ui.pinned, id];
}

// ─── Per-session Deck metadata (session-meta.json server-side, shared across browsers) ───────
// Archived flag + snooze deadline live in a server store mirrored in ui.meta (same scheme as
// tags): optimistic local update, then persistence — the server re-normalizes and is the
// source of truth (it prunes expired snoozes and empty entries).
function patchMeta(id, patch) {
  const merged = { ...(ui.meta[id] || {}), ...patch };
  if (merged.archived !== true) delete merged.archived;
  if (merged.incognito !== true) delete merged.incognito;
  if (!(merged.snoozeUntil > Date.now())) delete merged.snoozeUntil;
  const next = { ...ui.meta };
  if (Object.keys(merged).length) next[id] = merged;
  else delete next[id];
  ui.meta = next;
  saveSessionMeta(id, patch).then((res) => { if (res.ok && res.data.meta) ui.meta = res.data.meta; }).catch(() => {});
}
// archive / unarchive a session (toggle). An archived session is hidden from the Deck
// (decision queue + fleet) by default; reversible. Archiving ALSO stops the underlying
// session — the old stop/archive distinction is gone: archiving IS the "done, shut it down"
// action. Unarchiving only flips the flag (a stopped session is restarted via Resume, not here).
// Archiving a group's MOTHER archives (and stops) the whole group; unarchiving it brings every
// member back. A child is archived on its own and stays in its group.
export function toggleArchive(id) {
  const willArchive = !isArchived(id);
  const ids = groupMotherOf(id) === id ? groupMemberIds(id) : [id];
  const open = page.params?.id;
  // The sidebar always keeps the open session listed, so archiving it changed nothing on screen.
  const leaveOpen = willArchive && ids.includes(open);
  const order = leaveOpen ? sidebarOrder() : []; // read before the archive moves the open row away
  // A pin keeps a session out of Archived, so archiving the pinned row itself drops its pin.
  // Pinned members of an archived group keep theirs and stay in view.
  if (willArchive && ui.pinned.includes(id)) togglePin(id);
  for (const m of ids) {
    if (isArchived(m) === willArchive) continue;
    patchMeta(m, { archived: willArchive });
    if (willArchive) kill(m).catch(() => {});
  }
  if (leaveOpen) {
    const onScreen = splitPanes().map((p) => p.id);
    const next = sessionAfter(order, open, [...ids, ...onScreen]) ?? pickCandidate();
    goto(next ? '/session/' + encodeURIComponent(next) : '/', { replace: true });
  }
}
// The sidebar lends its row order (session ids), so archiving the open session opens the row below.
let sidebarOrder = () => [];
export function provideSessionOrder(fn) {
  sidebarOrder = fn;
  return () => { if (sidebarOrder === fn) sidebarOrder = () => []; };
}
export function isArchived(id) { return !!(ui.meta[id] && ui.meta[id].archived); }
// remove the archived flag WITHOUT stopping anything — used when RELAUNCHING an archived session
// (resume): bringing it back to life should also bring it back into the live fleet. No-op if the
// session isn't archived.
export function unarchive(id) { if (isArchived(id)) patchMeta(id, { archived: false }); }
// "Effectively archived" for the Deck/fleet: explicitly archived, or a finished session that has
// gone cold. Takes the session object (needs its state and lastActivity).
//
// "Finished" and "archived" are NOT the same thing, and conflating them cost real time: restarting
// hooked kills the CLI subprocesses, `SessionEnd` fires, the session flips to 'ended' and used to
// leave the active list on the spot — so a session you never archived had to be hunted down in the
// Archived tab. A session that ended in the last 24 h stays where you look for it, with its Resume
// button. Only an EXPLICIT archive moves a session immediately. A pinned session never goes cold.
export function isSessionArchived(s) {
  return !!s && isEffectivelyArchived(s, { archived: isArchived(s.id), pinned: ui.pinned.includes(s.id) });
}
// ─── Mode incognito (drapeau par session dans session-meta, cf. server/sessionMeta.js) ───────
// Pour les screenshares : quand le mode est actif, le dashboard n'affiche QUE les sessions
// marquées incognito. Le drapeau est posé par le serveur au lancement (une session lancée
// pendant le mode, et toute sous-session qu'elle crée), ou à la main ici. Le mode lui-même est
// local au navigateur (localStorage) — c'est un état d'affichage, pas un fait sur la session.
export function isIncognito(id) { return !!(ui.meta[id] && ui.meta[id].incognito); }
// Marquer la mère marque tout le groupe : une moitié de groupe visible et l'autre masquée n'a
// aucun sens (même raison que toggleArchive). Une fille se marque seule.
export function toggleIncognito(id) {
  const next = !isIncognito(id);
  const ids = groupMotherOf(id) === id ? groupMemberIds(id) : [id];
  for (const m of ids) if (isIncognito(m) !== next) patchMeta(m, { incognito: next });
}
export function toggleIncognitoMode() {
  ui.incognito = !ui.incognito;
  // Un filtre de tag actif sur un tag qui vient de disparaître de la barre viderait la sidebar
  // sans rien pour l'expliquer. Les filtres sont transitoires : on repart propre.
  ui.tagFilters = [];
  ui.repoFilters = [];
}

// ─── Session groups (stored in session-meta, cf. server/sessionMeta.js) ──────────────────────
// Every session belongs to one group; a lone session is an implicit one-member group. A group is
// identified by its MOTHER: children carry `groupOf: motherId`, ordered by `groupAt`.
export function groupMotherOf(id) { return (ui.meta[id] && ui.meta[id].groupOf) || id; }
// Mother first, then the children depth-first, siblings in join order (ids — members may be
// missing from data.sessions). `groupParent` nests a child under another member.
export function groupMemberIds(motherId) {
  const byParent = new Map();
  for (const k of Object.keys(ui.meta)) {
    const e = ui.meta[k];
    if (e.groupOf !== motherId) continue;
    const p = e.groupParent || motherId;
    if (!byParent.has(p)) byParent.set(p, []);
    byParent.get(p).push(k);
  }
  const out = [];
  const walk = (id) => {
    out.push(id);
    for (const k of (byParent.get(id) || []).sort((a, b) => (ui.meta[a].groupAt || 0) - (ui.meta[b].groupAt || 0))) walk(k);
  };
  walk(motherId);
  return out;
}
// Session objects of `id`'s group (mother first), limited to known sessions.
export function groupSessions(id) {
  const byId = new Map(data.sessions.map((s) => [s.id, s]));
  return groupMemberIds(groupMotherOf(id)).map((k) => byId.get(k)).filter(Boolean);
}
export function isGrouped(id) { return groupSessions(id).length > 1; }
// Folds a session list into groups — the unit every list panel renders. Order is preserved: a
// group ranks where its first member in `list` ranked (so a pre-sorted list yields groups sorted
// by their most pressing member). The mother always heads her group, even when she's not in
// `list` herself (filtered out, archived…) while a child is. `depth` maps each child to its nesting
// level, counting only the ancestors present in `list`. → [{ key, mother, children, all, depth }]
export function groupUnits(list) {
  const byId = new Map(data.sessions.map((x) => [x.id, x]));
  const buckets = new Map();
  for (const x of list) {
    const m = groupMotherOf(x.id);
    if (!buckets.has(m)) buckets.set(m, []);
    buckets.get(m).push(x);
  }
  return [...buckets].map(([m, members]) => {
    const mother = byId.get(m) || members[0];
    const inList = new Set(members.map((x) => x.id));
    const children = groupMemberIds(m).filter((k) => k !== mother.id && inList.has(k)).map((k) => byId.get(k));
    const depth = new Map(children.map((c) => {
      let d = 1;
      for (let p = ui.meta[c.id].groupParent; p && p !== mother.id; p = ui.meta[p]?.groupParent) if (inList.has(p)) d++;
      return [c.id, d];
    }));
    return { key: m, mother, children, all: [mother, ...children], depth };
  });
}
// True when every known member of `id`'s group is (effectively) archived.
export function isGroupArchived(id) {
  return groupSessions(id).every(isSessionArchived);
}
// Custom group name, or the mother's title.
export function groupName(id) {
  const mother = groupMotherOf(id);
  const custom = ui.meta[mother] && ui.meta[mother].groupName;
  return custom || sessionTitle(data.sessions.find((s) => s.id === mother) || { id: mother });
}
function applyMetaOp(op, id, extra) {
  return sessionMetaOp(op, id, extra)
    .then((res) => { if (res.ok && res.data.meta) ui.meta = res.data.meta; return res; })
    .catch(() => ({ ok: false, data: {} }));
}
// Session being dragged (cf. groupDnd.js) — lets panels reveal a « detach » drop zone.
export const dnd = $state({ id: null });
export const joinGroup = (id, targetId) => (id && targetId && id !== targetId ? applyMetaOp('join', id, { target: targetId }) : Promise.resolve());
export const leaveGroup = (id) => applyMetaOp('leave', id);
export const setGroupMother = (id) => applyMetaOp('mother', id);
export const renameGroup = (id, name) => applyMetaOp('rename', id, { name });
// Worktrees attached to a session, reviewed in its Review lens (session-meta `worktrees`).
export const attachWorktree = (id, path) => applyMetaOp('attach-worktree', id, { path });
export const detachWorktree = (id, path) => applyMetaOp('detach-worktree', id, { path });

// ─── Sidebar folders (cf. server/folders.js) ─────────────────────────────────────────────────
// A folder holds whole groups; a deleted folder's id may linger in the meta of another client.
export function folderOf(id) {
  const f = ui.meta[groupMotherOf(id)]?.folder;
  return ui.folders.some((x) => x.id === f) ? f : null;
}
export const moveToFolder = (id, folder) => applyGroupOp('folder', id, { folder });
function applyFolderOp(op, extra) {
  return folderOp(op, extra).then((res) => {
    if (!res.ok) return null;
    ui.folders = res.data.folders;
    ui.meta = res.data.meta;
    return res.data.folders;
  }).catch(() => null);
}
export const createFolder = (name) => applyFolderOp('create', { name }).then((list) => list?.at(-1)?.id ?? null);
export const renameFolder = (id, name) => applyFolderOp('rename', { id, name });
export const deleteFolder = (id) => applyFolderOp('delete', { id });
export async function loadFolders() {
  try { ui.folders = (await getFolders()).folders || []; } catch (_) {}
}

// snooze a session's decision card for N hours (Deck). Cleared by passing 0/negative hours.
export function snoozeSession(id, hours = 1) {
  snoozeSessionUntil(id, hours > 0 ? Date.now() + hours * 3600_000 : null);
}
export function snoozeSessionUntil(id, until) { patchMeta(id, { snoozeUntil: until || null }); }
export function wakeSession(id) { if (snoozeUntil(id)) patchMeta(id, { snoozeUntil: null }); }
// epoch ms until which the session's decision is snoozed (0 when not snoozed).
export function snoozeUntil(id) { return (ui.meta[id] && ui.meta[id].snoozeUntil) || 0; }

// ─── Split view (VS Code / Arc style grid, in the normal session view) ────────────────────────
// The /session/<id> workspace tiles sessions in a 2D grid: COLUMNS laid out horizontally, each
// column stacking one or more ROWS (panes) vertically → both horizontal AND vertical splits.
// Shape: split.cols = [ { w, rows: [ { id, h } ] } ]. `w`/`h` are flex-grow ratios (resizable);
// `id` is the session shown (null = empty pane → picker). The ANCHOR pane (col 0, row 0) always
// mirrors the route session (see `anchorSplit`). Persisted across reloads (localStorage).
const MAX_COLS = 3;      // horizontal splits
const MAX_ROWS = 3;      // vertical splits per column
const MAX_PANES = 4;     // total panes (keeps each usable)
function freshGrid() { return { cols: [{ w: 1, rows: [{ id: null, h: 1 }] }] }; }
const splitPersisted = (() => {
  if (typeof localStorage === 'undefined') return null;
  try {
    const g = JSON.parse(localStorage.getItem('hooked.split') || 'null');
    if (g && Array.isArray(g.cols) && g.cols.length && g.cols.every((c) => Array.isArray(c.rows) && c.rows.length)) return g;
  } catch {}
  return null;
})();
export const split = $state(splitPersisted || freshGrid());
if (typeof localStorage !== 'undefined') {
  $effect.root(() => {
    $effect(() => { try { localStorage.setItem('hooked.split', JSON.stringify({ cols: split.cols })); } catch {} });
  });
}

// total panes across the grid.
export function paneCount() { return split.cols.reduce((n, c) => n + c.rows.length, 0); }
export function canSplit() { return paneCount() < MAX_PANES; }
// flat list of every pane with its grid coordinates — [{ id, col, row }].
export function splitPanes() {
  const out = [];
  split.cols.forEach((c, col) => c.rows.forEach((r, row) => out.push({ id: r.id, col, row })));
  return out;
}
// the anchor pane (col 0, row 0) is bound to the route: force it to `primary` on navigation.
export function anchorSplit(primary) {
  if (!split.cols.length) split.cols = freshGrid().cols;
  if (!split.cols[0].rows.length) split.cols[0].rows = [{ id: primary, h: 1 }];
  if (split.cols[0].rows[0].id !== primary) split.cols[0].rows[0] = { ...split.cols[0].rows[0], id: primary };
}
// most-recently-active OTHER session not already in the grid (fills a fresh pane).
function pickCandidate() {
  const used = new Set(splitPanes().map((p) => p.id));
  const cand = data.sessions
    .filter((s) => !used.has(s.id) && !isSessionArchived(s))
    .sort((a, b) => String(b.lastActivity || '').localeCompare(String(a.lastActivity || '')));
  return cand[0]?.id ?? null;
}
// add a new COLUMN to the right, seeded with the most-recent free session.
export function splitRight() {
  if (split.cols.length >= MAX_COLS || paneCount() >= MAX_PANES) return;
  split.cols = [...split.cols, { w: 1, rows: [{ id: pickCandidate(), h: 1 }] }];
}
// add a ROW below inside a given column (vertical split).
export function splitDown(col) {
  const c = split.cols[col];
  if (!c || c.rows.length >= MAX_ROWS || paneCount() >= MAX_PANES) return;
  const rows = [...c.rows, { id: pickCandidate(), h: 1 }];
  split.cols = split.cols.map((x, i) => (i === col ? { ...x, rows } : x));
}
// open a new pane (column to the right) showing a SPECIFIC session — the sidebar's "split beside".
export function addSplit(id) {
  if (!id || !canSplit() || split.cols.length >= MAX_COLS || isInSplit(id)) return;
  split.cols = [...split.cols, { w: 1, rows: [{ id, h: 1 }] }];
}
// change which session lives in a pane (per-pane picker). Anchor changes are handled by the route.
export function setPaneSession(col, row, id) {
  const c = split.cols[col];
  if (!c || !c.rows[row]) return;
  const rows = c.rows.map((r, i) => (i === row ? { ...r, id } : r));
  split.cols = split.cols.map((x, i) => (i === col ? { ...x, rows } : x));
}
// close a pane; empties collapse the column. The anchor (0,0) can never be closed.
export function closePane(col, row) {
  if (col === 0 && row === 0) return;
  const c = split.cols[col];
  if (!c) return;
  const rows = c.rows.filter((_, i) => i !== row);
  if (rows.length) split.cols = split.cols.map((x, i) => (i === col ? { ...x, rows } : x));
  else split.cols = split.cols.filter((_, i) => i !== col);
}
export function isSplit() { return paneCount() > 1; }
export function isInSplit(id) { return splitPanes().some((p) => p.id === id); }
// Split the current session with the most-recently-active OTHER session (header button + shortcut):
// opens one more pane to the right. No-op if there's no candidate or we're at the pane cap.
export function splitWithMostRecent(currentId) {
  if (!canSplit()) return;
  if (pickCandidate()) splitRight();
}

// Local title override, persisted like pins. Empty/blank removes it and falls back to the
// transcript's title (/rename, else ai-title, else first prompt).
export function renameSession(id, name) {
  const next = { ...ui.names };
  if (name && name.trim()) next[id] = name.trim().slice(0, 120);
  else delete next[id];
  ui.names = next;
}

// tags d'une session (tableau, jamais null). Miroir du store serveur (tags.json).
export function sessionTags(id) {
  return ui.tags[id] || [];
}
// remplace les tags d'une session (dédupliqués, rognés). Liste vide → on retire l'entrée.
// Mise à jour optimiste du miroir local + persistance serveur (le serveur re-normalise et fait foi).
export function setSessionTags(id, list) {
  const clean = [...new Set(list.map((t) => t.trim()).filter(Boolean).map((t) => t.slice(0, 40)))];
  const next = { ...ui.tags };
  if (clean.length) next[id] = clean;
  else delete next[id];
  ui.tags = next;
  saveTags(id, clean).then((res) => { if (res.ok && res.data.tags) ui.tags = res.data.tags; }).catch(() => {});
}
// Asks the server for model-suggested tags; they are merged server-side, never replacing existing ones.
export async function suggestSessionTags(id) {
  const res = await suggestTags(id);
  if (!res.ok) throw new Error((res.data && res.data.error) || 'suggestion failed');
  if (res.data.tags) ui.tags = res.data.tags;
}
// Listes de tags des sessions VISIBLES. En incognito, la barre de filtres, les suggestions de la
// modale et le gestionnaire de tags des réglages nommeraient sinon les sessions qu'on vient
// justement de masquer — un tag est aussi bavard qu'un titre.
function visibleTagLists() {
  const e = Object.entries(ui.tags);
  return (ui.incognito ? e.filter(([id]) => isIncognito(id)) : e).map(([, list]) => list);
}
// tous les tags en usage (triés, uniques) — alimente la barre de filtres.
export function allTags() {
  return [...new Set(visibleTagLists().flat())].sort((a, b) => a.localeCompare(b));
}
// nombre de sessions portant un tag donné.
export function tagUsage(tag) {
  return visibleTagLists().filter((list) => list.includes(tag)).length;
}
// supprime un tag globalement (retiré de toutes les sessions) — les tags n'ont pas
// d'existence propre, ils vivent via les sessions. Retire aussi le tag des filtres actifs.
// Mise à jour optimiste du miroir local + persistance serveur (le serveur re-normalise et fait foi).
export function deleteTag(tag) {
  const next = {};
  // Another machine's sessions (multi-machine hub) keep their tags over there: one write per
  // session that had the tag, routed by the hub; the bulk replace only covers this machine's.
  const local = {};
  const remote = [];
  const driving = settings.featureFlags?.multiMachineDrive === true;
  const remoteIds = new Set(driving ? data.sessions.filter((s) => s.node).map((s) => s.id) : []);
  for (const [id, list] of Object.entries(ui.tags)) {
    const kept = list.filter((t) => t !== tag);
    if (kept.length) next[id] = kept;
    if (!remoteIds.has(id)) { if (kept.length) local[id] = kept; }
    else if (kept.length !== list.length) remote.push([id, kept]);
  }
  ui.tags = next;
  ui.tagFilters = ui.tagFilters.filter((t) => t !== tag);
  const done = (res) => { if (res.ok && res.data.tags) ui.tags = res.data.tags; };
  replaceTags(remoteIds.size ? local : next).then(done).catch(() => {});
  for (const [id, kept] of remote) saveTags(id, kept).then(done).catch(() => {});
}

// titre à afficher pour une session : surcharge custom si présente, sinon titre auto.
export function sessionTitle(s) {
  return (s && ui.names[s.id]) || (s && s.title) || '(untitled)';
}

// mode focus : masque le header global + replie la sidebar → la discussion prend tout l'espace.
export function toggleFocus() { ui.focus = !ui.focus; }

// ─── Thème (clair / sombre / système) ──────────────────────────────────────────────────────
// Persisté sous une clé dédiée ('hooked.theme'), lue aussi par le script anti-FOUC de app.html.
// 'system' (défaut) = aucun data-theme → prefers-color-scheme décide ; 'light'/'dark' = forcé.
const THEME_KEY = 'hooked.theme';
const THEME_ORDER = ['system', 'light', 'dark'];
function readTheme() {
  if (typeof localStorage === 'undefined') return 'system';
  try { const t = localStorage.getItem(THEME_KEY); return THEME_ORDER.includes(t) ? t : 'system'; }
  catch { return 'system'; }
}
// pose (ou retire) l'attribut data-theme sur <html> selon le choix courant.
function applyTheme() {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (ui.theme === 'light' || ui.theme === 'dark') root.setAttribute('data-theme', ui.theme);
  else root.removeAttribute('data-theme'); // 'system' → laisse la media query décider
}
export function setTheme(t) {
  ui.theme = THEME_ORDER.includes(t) ? t : 'system';
  try { localStorage.setItem(THEME_KEY, ui.theme); } catch {}
  applyTheme();
}
// cycle Système → Clair → Sombre → Système… (le bouton du header appelle ça).
export function cycleTheme() {
  setTheme(THEME_ORDER[(THEME_ORDER.indexOf(ui.theme) + 1) % THEME_ORDER.length]);
}

// ─── Color scheme (palette : default / legacy) ──────────────────────────────────────────────
// Axe ORTHOGONAL au clair/sombre : on choisit la palette, le clair/sombre reste géré par `theme`.
// Persisté sous 'hooked.scheme', relu par le script anti-FOUC de app.html.
// 'default' (défaut) = aucun data-scheme → le monde café (« La Roue des arômes ») ;
// 'indigo' = data-scheme="indigo" → l'ancienne palette indigo par défaut, inchangée ;
// 'legacy' = data-scheme="legacy" → ancien thème crème/terracotta ;
// 'datadog' = data-scheme="datadog" → violet Datadog, surfaces froides, densité d'outil ;
// 'gruvbox' = data-scheme="gruvbox" → palette gruvbox (crème / brun chaud, accent orange) ;
// 'claude'  = data-scheme="claude"  → la webui de Claude Desktop (ivoire chaud, argile, rayons larges) ;
// 'hermes'  = data-scheme="hermes"  → Hermes Desktop (neutres GitHub, bleu Nous, angles quasi vifs).
const SCHEME_KEY = 'hooked.scheme';
const SCHEME_ORDER = ['default', 'indigo', 'legacy', 'datadog', 'gruvbox', 'claude', 'hermes'];
function readScheme() {
  if (typeof localStorage === 'undefined') return 'default';
  try { const s = localStorage.getItem(SCHEME_KEY); return SCHEME_ORDER.includes(s) ? s : 'default'; }
  catch { return 'default'; }
}
// pose (ou retire) l'attribut data-scheme sur <html> selon le choix courant.
function applyScheme() {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (ui.scheme !== 'default') root.setAttribute('data-scheme', ui.scheme);
  else root.removeAttribute('data-scheme'); // 'default' → aucun attribut, palette de base
}
export function setScheme(s) {
  ui.scheme = SCHEME_ORDER.includes(s) ? s : 'default';
  try { localStorage.setItem(SCHEME_KEY, ui.scheme); } catch {}
  applyScheme();
}

// ─── Corners (arrondis : round / sharp) ──────────────────────────────────────────────────────
// TROISIÈME axe orthogonal, indépendant du clair/sombre ET de la palette : la forme des angles.
// 'round' (défaut) = aucun attribut ; 'sharp' = data-corners="sharp" → tout à angle vif (cf. la
// règle unique dans app.css). Séparé de `scheme` à dessein : `scheme` choisit des COULEURS, et on
// veut pouvoir prendre les angles vifs avec n'importe quelle palette.
const CORNERS_KEY = 'hooked.corners';
const CORNERS_ORDER = ['round', 'sharp'];
function readCorners() {
  if (typeof localStorage === 'undefined') return 'round';
  try { const c = localStorage.getItem(CORNERS_KEY); return CORNERS_ORDER.includes(c) ? c : 'round'; }
  catch { return 'round'; }
}
function applyCorners() {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (ui.corners === 'sharp') root.setAttribute('data-corners', ui.corners);
  else root.removeAttribute('data-corners'); // 'round' → aucun attribut, arrondis d'origine
}
export function setCorners(c) {
  ui.corners = CORNERS_ORDER.includes(c) ? c : 'round';
  try { localStorage.setItem(CORNERS_KEY, ui.corners); } catch {}
  applyCorners();
}

// ─── Interface (full / minimal) ──────────────────────────────────────────────────────────────
// Fourth orthogonal axis: how much secondary chrome the web UI shows. 'full' (default) = no
// attribute; 'minimal' = data-interface="minimal" → the rules at the end of app.css hide gauges,
// hints, tags, decorations and flatten the surfaces. CSS only: every hidden control stays
// reachable through the command palette, the ⋯ menus or Settings. Read again by app.html.
const INTERFACE_KEY = 'hooked.interface';
const INTERFACE_ORDER = ['full', 'minimal'];
function readInterface() {
  if (typeof localStorage === 'undefined') return 'full';
  try { const v = localStorage.getItem(INTERFACE_KEY); return INTERFACE_ORDER.includes(v) ? v : 'full'; }
  catch { return 'full'; }
}
function applyInterface() {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (ui.iface === 'minimal') root.setAttribute('data-interface', ui.iface);
  else root.removeAttribute('data-interface');
}
export function setInterface(v) {
  ui.iface = INTERFACE_ORDER.includes(v) ? v : 'full';
  try { localStorage.setItem(INTERFACE_KEY, ui.iface); } catch {}
  applyInterface();
}

// `ui` is built at the top of this module, before the *_KEY / *_ORDER constants above exist: the
// read* calls in its initializer hit their temporal dead zone, fall into the catch and return the
// default. The attributes on <html> were right (app.html sets them), but the Settings chips and the
// theme cycle started from the default. Read the stored choices again now that the constants exist.
ui.theme = readTheme();
ui.scheme = readScheme();
ui.corners = readCorners();
ui.iface = readInterface();

// Liste des sessions. `raw` porte ce que renvoie le serveur ; `data.sessions` est la vue que
// lisent TOUS les panneaux — d'où le filtre incognito ici, en un seul point, plutôt que répété
// dans la sidebar, le Deck, les splits, le sélecteur de groupe…
const raw = $state({ sessions: [] });
const prov = $state({ providers: { claude: true, pi: false }, providerList: [] });
export const data = {
  // { [id]: enabled } and the full descriptors (label, badge, colour, capabilities) of every
  // provider — cf. src/lib/providers.js. Reactive: components pass providerList to the helpers.
  get providers() { return prov.providers; },
  set providers(v) { prov.providers = v; },
  get providerList() { return prov.providerList; },
  set providerList(v) { prov.providerList = v; setProviderList(v); },
  get sessions() { return ui.incognito ? raw.sessions.filter((s) => isIncognito(s.id)) : raw.sessions; },
  set sessions(v) { raw.sessions = v; },
};

// ─── Notifications navigateur ────────────────────────────────────────────────────────────────
// Notifie quand une session « a fini / attend ta réponse » : question en attente (hasQuestion),
// attention (permission), waiting (fin de tour, hook Stop), background (fin de tour + job de fond
// encore actif) ou ended (session terminée). Logique pure extraite dans ./notify.js (testable).
// On ne notifie que sur le FRONT MONTANT (changement d'état), jamais en rafale au chargement
// (1er passage = mémorisation seule).
const prevNotifyKey = new Map(); // sessionId → dernière clé notifiable connue
let notifySeeded = false;         // 1er passage : on mémorise l'état sans notifier
function notifyEnabled() {
  return ui.notify && typeof Notification !== 'undefined' && Notification.permission === 'granted';
}
function fireNotification(s, kind) {
  try {
    const n = new Notification(`${kind.icon} ${sessionTitle(s)}`, {
      body: `${s.projectName || 'session'} — ${kind.label}`,
      tag: 'hooked-session-' + s.id, // remplace la notif précédente de la même session
      renotify: true,
    });
    n.onclick = () => { try { window.focus(); location.assign('/session/' + encodeURIComponent(s.id)); } catch {} };
  } catch (_) {}
}
function checkNotifications(sessions) {
  const next = new Map();
  for (const s of sessions) next.set(s.id, notifyKeyFor(s));
  if (notifySeeded && ui.notify) {
    let pinged = false;
    for (const s of sessions) {
      const key = next.get(s.id);
      if (key && key !== (prevNotifyKey.get(s.id) || '')) {
        if (notifyEnabled()) fireNotification(s, NOTIFY_KINDS[key]); // popup bureau natif (contexte sécurisé)
        pinged = true;
      }
    }
    if (pinged) playPing(); // son : repli qui marche partout (même http)
  }
  prevNotifyKey.clear();
  for (const [id, k] of next) prevNotifyKey.set(id, k);
  notifySeeded = true;
  applyTitleBadge(sessions); // badge d'onglet : repli qui marche partout
}

// ── Repli universel (sans contexte sécurisé) : badge dans le titre de l'onglet + bip audio.
// Les notifs natives exigent HTTPS/localhost ; ce repli garantit un signal quel que soit l'accès
// (IP LAN, MagicDNS, VPN… en HTTP). Le badge = nb de sessions qui t'attendent.
function applyTitleBadge(sessions = data.sessions) {
  if (typeof document === 'undefined') return;
  const base = '🪝 hooked';
  if (!ui.notify) { document.title = base; return; }
  const n = sessions.reduce((a, s) => {
    if (snoozeUntil(s.id) > Date.now()) return a; // session snoozée depuis le Deck → pas de badge
    return a + (countsForBadge(notifyKeyFor(s)) ? 1 : 0);
  }, 0);
  document.title = n > 0 ? `(${n}) 🔔 ${base}` : base;
}
let audioCtx = null;
function primeAudio() { // à appeler sur un geste utilisateur (déblocage de l'autoplay)
  try {
    if (typeof AudioContext === 'undefined') return;
    if (!audioCtx) audioCtx = new AudioContext();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch {}
}
function playPing() {
  try {
    if (!audioCtx || audioCtx.state !== 'running') return;
    const o = audioCtx.createOscillator(), g = audioCtx.createGain(), t = audioCtx.currentTime;
    o.type = 'sine'; o.frequency.value = 880;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.18, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
    o.connect(g); g.connect(audioCtx.destination);
    o.start(t); o.stop(t + 0.26);
  } catch {}
}

// Active/désactive les notifications. Natif (popup bureau) si contexte sécurisé + permission ;
// sinon repli universel (badge d'onglet + son) qui marche partout, y compris en HTTP sur IP/LAN.
export async function toggleNotify() {
  if (ui.notify) { ui.notify = false; applyTitleBadge(); return; }
  ui.notify = true;
  primeAudio(); // ce clic débloque l'audio (autoplay policy)
  const secure = typeof isSecureContext === 'undefined' ? true : isSecureContext;
  const nativeOk = typeof Notification !== 'undefined' && secure;
  if (nativeOk && Notification.permission === 'default') { try { await Notification.requestPermission(); } catch {} }
  if (!(nativeOk && Notification.permission === 'granted')) {
    alert(`Notifications enabled in "fallback" mode: tab badge + sound (works everywhere, even over HTTP).\n\nNative desktop popups require a secure context — you're on ${location.origin}. Open the dashboard via HTTPS or http://localhost:4123 (same machine).`);
  }
  applyTitleBadge();
}

// Explicit provider refresh (after a settings change: /api/sessions may answer 304).
export async function loadProviders() {
  try {
    const r = await getProviders();
    if (r && Array.isArray(r.providers)) {
      data.providerList = r.providers;
      data.providers = r.enabled || data.providers;
    }
    return r;
  } catch (_) { return null; }
}

export async function loadSessions() {
  try {
    const full = await getSessionsFull();
    const sessions = full.sessions;
    data.providers = full.providers || data.providers;
    if (Array.isArray(full.providerList)) data.providerList = full.providerList;
    // A new session may have been grouped — or flagged incognito — server-side (MCP start_session,
    // launch) → resync the meta. Compared against the RAW list: in incognito mode the visible one
    // is empty until the meta resync lands, which would stop it from ever happening.
    const known = new Set(raw.sessions.map((s) => s.id));
    const fresh = raw.sessions.length && sessions.some((s) => !known.has(s.id));
    data.sessions = sessions;
    // (and once more a bit later: the join lands when the launch reports its id, which can trail
    // the session's first appearance in the list).
    if (fresh) { loadFolders(); loadSessionMeta(); setTimeout(loadSessionMeta, 3000); }
    // Deliberately the VISIBLE list: in incognito mode a desktop popup carrying the title of a
    // hidden session is exactly what the mode exists to prevent.
    checkNotifications(data.sessions);
  } catch (_) {}
}

// ─── Réglages persistants (settings.json côté serveur, partagés entre navigateurs) ───────────
// Miroir réactif du store serveur. Chargé au démarrage (startLive) ; la page Réglages édite via
// updateSettings (patch partiel → persiste → resync). Défauts alignés sur server/settings.js.
// The keys of extensions are not here: the server sends those of the extensions that are on.
export const settings = $state({
  speechLang: 'fr-FR',
  speechEnabled: true,
  statusBar: { permissionMode: true, modelEffort: true, focusBtn: true },
  defaultModel: '', defaultEffort: '', defaultMode: '',
  defaultProvider: 'claude', // cf. server/settings.js
  utilityProvider: '', // cf. server/oneShot.js
  providers: { claude: 'auto', pi: 'auto' }, // override détection auto des providers, cf. server/providers.js
  defaultProfile: '', // cf. server/settings.js
  favoriteProjects: [],
  autoCompact: { enabled: false, minContextK: 100 }, // cf. server/settings.js
  sidebarCache: { display: 'badge', windowMin: 15 }, // cf. server/settings.js
  featureFlags: { dockActions: false, multiMachineDrive: false, accessControl: false },
  sessionSchedules: true, // cf. server/settings.js
  editor: 'vscode', // éditeur préféré (clé de src/lib/editors.js) pour les liens « open in editor »
  defaultPage: 'deck',
  navTabs: ['sessions'], // onglets de nav visibles (paramétrable ; the server adds the extensions' default ones)
  extensions: {}, // extensions switched on / off, id → on (docs/extensions.md)
  hiddenModels: [...DEFAULT_HIDDEN_MODELS], // versions de modèle masquées des sélecteurs (liste noire)
  hiddenPiModels: [...DEFAULT_HIDDEN_PI_MODELS], // idem pour le catalogue pi (liste noire)
});
// The server's object replaces the mirror: a key it no longer sends (its extension was switched
// off) must not linger here.
function setSettings(fresh) {
  for (const k of Object.keys(settings)) if (!(k in fresh)) delete settings[k];
  Object.assign(settings, fresh);
}
export async function loadSettings() {
  try { setSettings(await getSettings()); } catch (_) {}
}
export async function updateSettings(patch) {
  const res = await apiSaveSettings(patch);
  if (res.ok && res.data.settings) setSettings(res.data.settings);
  return res;
}

// ─── Compte Claude signé (top bar avatar/menu) ────────────────────────────────────────────────
// Miroir de `claude auth status` + ~/.claude.json (server/account.js). Rechargé au démarrage et
// après un login/logout réussi (AccountModal appelle loadAccount() une fois le flow terminé) —
// pas de polling : l'identité ne bouge que via une action explicite de l'utilisateur.
export const account = $state({
  loggedIn: null, email: null, displayName: null, organizationName: null, subscriptionType: null,
});
export async function loadAccount() {
  try { Object.assign(account, await getAccount()); } catch (_) {}
}

// ─── Étiquettes de session (tags.json côté serveur, partagées entre navigateurs) ──────────────
// Chargé au démarrage (startLive).
export async function loadTags() {
  try {
    const res = await getTags();
    ui.tags = res.tags || {};
  } catch (_) {}
}

// ─── Per-session Deck metadata (session-meta.json server-side) ────────────────────────────────
// Loaded at startup (startLive).
export async function loadSessionMeta() {
  try {
    const res = await getSessionMeta();
    ui.meta = res.meta || {};
  } catch (_) {}
}

// Version du build front (générée par SvelteKit, change à chaque build). Sert à l'auto-reload :
// si le service est redéployé avec un nouveau front, on le détecte à la reconnexion SSE.
let loadedVersion = null;
async function appVersion() {
  try { const r = await fetch('/_app/version.json', { cache: 'no-store' }); return (await r.json()).version; }
  catch { return null; }
}

let started = false;
export function startLive() {
  if (started) return; // une seule connexion SSE pour toute la durée de vie de l'app
  started = true;
  // 1er chargement immédiat. On marque « chargé maintenant » AVANT le fetch (pas dans le .then) :
  // sinon lastLoadAt reste à 0 pendant ~550 ms et la RAFALE de ticks SSE au connect passe sous le
  // plancher de 250 ms → un 2e /api/sessions part en concurrence du 1er. En le posant tout de suite,
  // le throttle (1 s) absorbe la rafale de connect → un seul chargement au démarrage.
  lastLoadAt = Date.now();
  loadSessions();
  loadSettings();
  loadExtensions();
  loadTags();
  loadSessionMeta();
  loadFolders();
  loadAccount();
  appVersion().then((v) => { loadedVersion = v; }); // version de référence (au chargement)
  connectSSE({
    // A switch adds or removes an extension's keys from the settings.
    onExtensionsChanged: () => { loadExtensions(); loadSettings(); },
    onOpen: async () => {
      ui.live = true;
      loadExtensions();
      // reconnexion : si le build du front a changé (service redéployé), on recharge la page
      // pour servir la nouvelle version. Pas de reload au 1er connect (loadedVersion = la même).
      if (loadedVersion) { const v = await appVersion(); if (v && v !== loadedVersion) location.reload(); }
    },
    onError: () => { ui.live = false; },
    onTick: scheduleRefresh,
    // A window an extension opened (ctx.openWindow: Grafana's show_query…). In incognito, only
    // for a session that is on screen.
    onExtensionWindow: ({ extension, props, session }) => {
      if (session && ui.incognito && !data.sessions.some((x) => x.id === session)) return;
      if (ui.incognito && !session) return;
      floating.ext = { id: extension, props };
    },
    onUserTheme: reloadUserTheme,
  });
  // filet : rafraîchit la liste régulièrement même sans évènement
  setInterval(scheduleRefresh, 5000);
}

// Coalescing + throttle des refetch. Une rafale de ticks SSE (surtout le rejeu au CONNECT) se
// réduit à UN seul /api/sessions au lieu de 3-4 : trailing-debounce (les ticks rapprochés sont
// absorbés) + intervalle minimum entre deux chargements. Le live tolère très bien ~250 ms de
// latence sur une mise à jour ; ça supprime le pic de requêtes au premier chargement.
let refreshTimer = null;
let lastLoadAt = 0;
const REFRESH_DEBOUNCE = 250;   // ms : fenêtre d'absorption des ticks rapprochés
const REFRESH_MIN_GAP = 1000;   // ms : jamais plus d'un /api/sessions par seconde
function scheduleRefresh() {
  if (refreshTimer) return; // un refetch est déjà programmé → tick intermédiaire absorbé
  const wait = Math.max(REFRESH_DEBOUNCE, REFRESH_MIN_GAP - (Date.now() - lastLoadAt));
  refreshTimer = setTimeout(() => { refreshTimer = null; refresh(); }, wait);
}

async function refresh() {
  lastLoadAt = Date.now();
  await loadSessions();
  ui.tick++; // signale aux effets (détail de session ouvert, vue d'ensemble…) de se réévaluer
}

export const openModal = (type, data2) => { ui.modal = { type, data: data2 }; };
export const closeModal = () => { ui.modal = null; };
