// Petite couche d'accès à l'API JSON + flux SSE. Mêmes endpoints que l'ancien front.

import { deltaQuery, mergeDetail } from './detailDelta.js';

// Which machine a call goes to (multi-machine hub): '' for this hooked, '/n/<node>' for another
// machine's own API (src/routes/n). Only for calls that name no session: a request naming a remote
// session is routed to its machine by the hub itself (server/remoteRoute.js).
export const apiBase = (node) => (node ? '/n/' + encodeURIComponent(node) : '');

// A signed-out browser (login mode, session expired or revoked): back to the login page. The
// server marks such a 401 with X-Hooked-Auth (src/hooks.server.js).
function authGate(r) {
  if (r.status !== 401 || r.headers.get('x-hooked-auth') !== 'login') return;
  if (typeof location === 'undefined' || location.pathname === '/login') return;
  location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search);
}

export async function jget(url) {
  const r = await fetch(url);
  authGate(r);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
export async function jpost(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  authGate(r);
  const d = await r.json().catch(() => ({}));
  return { ok: r.ok && d.ok, status: r.status, data: d };
}

// Authentication (server/auth.js): who am I, the password, device tokens.
export const getAuthSession = () => jget('/api/auth/session');
export const setAuthPassword = (password, current) => jpost('/api/auth/password', { password, current });
export const getAuthTokens = () => jget('/api/auth/tokens');
export const createAuthToken = (name, scopes) => jpost('/api/auth/tokens', { name, scopes });
export async function revokeAuthToken(id) {
  const r = await fetch('/api/auth/tokens?id=' + encodeURIComponent(id), { method: 'DELETE' });
  const d = await r.json().catch(() => ({}));
  return { ok: r.ok && d.ok, status: r.status, data: d };
}
// Pairing codes (server/pairing.js): a one-time code an app trades for a device token.
export const getPairCodes = () => jget('/api/auth/pair-codes');
export const createPairCode = (name, scopes) => jpost('/api/auth/pair-codes', { name, scopes });
export async function cancelPairCode(id) {
  const r = await fetch('/api/auth/pair-codes?id=' + encodeURIComponent(id), { method: 'DELETE' });
  const d = await r.json().catch(() => ({}));
  return { ok: r.ok && d.ok, status: r.status, data: d };
}
export const logout = () => jpost('/api/auth/logout', {});

export const getSessions = async () => (await jget('/api/sessions')).sessions;
// Liste + providers configurés (claude/pi) en un seul appel — cf. /api/sessions.
export const getSessionsFull = () => jget('/api/sessions');
export const getSession = (id) => jget('/api/session?id=' + encodeURIComponent(id));
// Incremental variant for the open session: `prev` is the copy we hold; the server only sends the
// tail of the conversation and skips the heavy lists that did not change. Falls back to a full
// fetch when the response cannot be completed from `prev`.
export async function getSessionDelta(id, prev) {
  const d = mergeDetail(prev, await jget('/api/session?' + deltaQuery(prev, id)));
  return d || mergeDetail(null, await jget('/api/session?' + deltaQuery(null, id)));
}
// Full-text hits across every transcript (SQLite FTS, server-side). Results carry a snippet with
// <mark> tags around the match, ranked by bm25.
export const searchTranscripts = (q, limit = 50) =>
  jget(`/api/search?q=${encodeURIComponent(q)}&limit=${limit}`);
// Diff du working tree (git/jj) du projet de la session, dépôts imbriqués compris.
// { vcs:'git'|'jj'|null, root, changes, truncated, repos:[{ kind, root, label, primary, changes }] }.
export const getVcsDiff = (id) => jget('/api/session/vcs-diff?id=' + encodeURIComponent(id));
// `root`: a worktree attached to the session instead of its own checkout.
export const getVcsBaseDiff = (id, root = null) =>
  jget('/api/session/vcs-base-diff?id=' + encodeURIComponent(id) + (root ? '&root=' + encodeURIComponent(root) : ''));
// Branches locales (git) / bookmarks (jj) d'un dépôt du projet — sélecteur de la lentille Branch.
// { vcs, root, branches:[{ name, current }], default, repos:[{ kind, root, label, primary }] }.
export const getVcsBranches = (id, root = null) =>
  jget('/api/session/vcs-branches?id=' + encodeURIComponent(id) + (root ? '&root=' + encodeURIComponent(root) : ''));
// Diff d'une branche vs une base (merge-base → tête, façon « Files changed » d'une PR), ou des
// seuls commits `range` ({ from, to }, deux commits de la branche, bornes comprises).
// { vcs, root, branch, base, mergeBase, merged, commits, range, changes } — `commits` liste
// toujours la branche entière, `range` la sélection retenue par le serveur (null = tout).
export const getVcsBranchDiff = (id, branch, base = null, root = null, range = null) =>
  jget(`/api/session/vcs-branch?id=${encodeURIComponent(id)}&branch=${encodeURIComponent(branch)}`
    + (base ? '&base=' + encodeURIComponent(base) : '') + (root ? '&root=' + encodeURIComponent(root) : '')
    + (range ? `&from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}` : ''));
// Blame d'un fichier à une révision (vide = arbre de travail) — l'auteur de la ligne survolée
// dans un diff. { supported, root, rev, commits:[{ rev, author, mail, time, summary,
// uncommitted }], lines:[{ c, t } | null] } (`c` = index dans `commits`, `t` = texte de la ligne).
export const getVcsBlame = (id, file, rev = '') =>
  jget(`/api/session/vcs-blame?id=${encodeURIComponent(id)}&file=${encodeURIComponent(file)}`
    + (rev ? '&rev=' + encodeURIComponent(rev) : ''));
// Lines of a working-tree file rewritten by hand in a diff: { start, end, expected, text }.
// → { ok, status, data: { start, moved } | { error } }; status 409 when those lines changed on disk.
export const editFileLines = (id, file, edit) => jpost('/api/session/file-edit', { id, file, ...edit });
// Déclaration(s) probables d'un symbole, cherchées dans le dépôt du projet (git grep +
// partition heuristique) — le « go to definition » de la review. `file` = le fichier d'où part
// le clic (localité + imports), `rev` = '' pour l'arbre de travail.
// { supported, root, symbol, approximate, timedOut, origin, jump, declarations, references,
//   referenceCount } ; `jump` non nul = une unique déclaration nette, on peut y aller direct.
export const getSymbolDefs = (id, symbol, file, rev = '') =>
  jget(`/api/session/symbol?id=${encodeURIComponent(id)}&symbol=${encodeURIComponent(symbol)}`
    + `&file=${encodeURIComponent(file)}` + (rev ? '&rev=' + encodeURIComponent(rev) : ''));
// Tranche de lignes d'un fichier du projet à une révision, pour afficher une définition qui
// n'est pas dans la review. { supported, root, rel, lang, from, to, total, truncated, lines }.
export const getSource = (id, file, rev = '', from = 0, to = 0) =>
  jget(`/api/session/source?id=${encodeURIComponent(id)}&file=${encodeURIComponent(file)}`
    + (rev ? '&rev=' + encodeURIComponent(rev) : '') + (from ? `&from=${from}&to=${to}` : ''));
// Threads de revue ancrés dans la diff (Ship / Branch) : conversation par commentaire, partagée
// entre navigateurs et avec Claude (qui y répond via l'outil MCP reply_review_comment).
export const getReviewThreads = (id) => jget('/api/review?id=' + encodeURIComponent(id));
export const postReviewComment = (id, thread) => jpost('/api/review', { id, action: 'comment', thread });
export const editReviewThread = (id, threadId, text) => jpost('/api/review', { id, action: 'edit', threadId, text });
export const deleteReviewThread = (id, threadId) => jpost('/api/review', { id, action: 'delete', threadId });
export const replyReviewThread = (id, threadId, text) => jpost('/api/review', { id, action: 'reply', threadId, text });
export const archiveReviewThread = (id, threadId, archived = true) => jpost('/api/review', { id, action: 'archive', threadId, archived });
export const markReviewSent = (id, ids) => jpost('/api/review', { id, action: 'sent', ids });
export const startClaudeReview = (id, scope, rev) => jpost('/api/review', { id, action: 'start', scope, rev });
// Texte COMPLET d'un message user coupé dans la conversation (bulle marquée `truncated`),
// chargé quand on déplie la bulle. `uuid` = le forkUuid du message. { text }.
export const getMessageText = (id, uuid, agent = null) =>
  jget(`/api/session/message?id=${encodeURIComponent(id)}&uuid=${encodeURIComponent(uuid)}`
    + (agent ? '&agent=' + encodeURIComponent(agent) : ''));
// Diff COMPLET (sans plafond) d'un fichier changé, chargé à la demande (lentille Ship) quand
// l'entrée capée était marquée `truncated`. { change: {...} }.
export const getFileChangeFull = (id, path) =>
  jget(`/api/session/file-changes?id=${encodeURIComponent(id)}&path=${encodeURIComponent(path)}`);
// Usage « /usage » : rate limits du compte (5 h / 7 j) + contexte/effort de la session courante + budget 5 h.
// `profile`: the gauges of a profile that has an account of its own (default: the main account's).
export const getUsage = (profile, node = null) => jget(apiBase(node) + '/api/usage' + (profile ? '?profile=' + encodeURIComponent(profile) : ''));
// Flux SSE du log (.output) d'un job de fond, résolu côté serveur depuis (session, taskId).
// `onSeed(b64)` = queue initiale, `onData(b64)` = octets ajoutés, `onUnavailable()` = pas de log.
// Renvoie l'EventSource (appeler .close() pour arrêter).
export function connectBackgroundLog({ id, taskId, onSeed, onData, onUnavailable }) {
  const es = new EventSource(`/api/background/stream?id=${encodeURIComponent(id)}&taskId=${encodeURIComponent(taskId)}`);
  es.addEventListener('seed', (e) => onSeed && onSeed(e.data));
  es.addEventListener('data', (e) => onData && onData(e.data));
  es.addEventListener('unavailable', () => onUnavailable && onUnavailable());
  return es;
}
export const getFiles = (id, q, cwd, node = null) => jget(`${apiBase(node)}/api/files?id=${encodeURIComponent(id || '')}&q=${encodeURIComponent(q)}${cwd ? '&cwd=' + encodeURIComponent(cwd) : ''}`);
// Tools a driven session sends to the model (built-in + MCP, with token cost). No id = any driven session.
export const getLlmTools = (id) => jget(`/api/llm-tools${id ? '?id=' + encodeURIComponent(id) : ''}`);
export const getCommands = (id, q, cwd, provider, node = null) => jget(`${apiBase(node)}/api/commands?id=${encodeURIComponent(id || '')}&q=${encodeURIComponent(q)}${cwd ? '&cwd=' + encodeURIComponent(cwd) : ''}${provider ? '&provider=' + encodeURIComponent(provider) : ''}`);
export const getAgent = (session, agent) => jget(`/api/agent?session=${encodeURIComponent(session)}&agent=${encodeURIComponent(agent)}`);
// Défauts modèle/effort lus depuis ~/.claude (config Claude Code de l'utilisateur).
export const getDefaults = (node = null) => jget(apiBase(node) + '/api/defaults');
// Launch options of a provider (models, thinking / effort levels, modes) — the pickers of the New
// session screen, the live model switch and Cron. Memoised per provider for the page's life (the
// pi catalog takes a `pi --list-models`); `fresh` refetches.
// `node`: another machine's options (multi-machine hub), memoised apart.
const _provOpts = new Map();
export const getProviderOptions = (provider, fresh = false, node = null) => {
  if (!provider) return Promise.reject(new Error('provider required'));
  const key = (node ? node + ' ' : '') + provider;
  if (fresh || !_provOpts.has(key)) {
    _provOpts.set(key, jget(apiBase(node) + '/api/provider-options?provider=' + encodeURIComponent(provider)).catch((e) => { _provOpts.delete(key); throw e; }));
  }
  return _provOpts.get(provider);
};
// Providers + engines known to the server (settings page); reloadProviderEngines re-imports the
// external engine modules.
export const getProviders = (node = null) => jget(apiBase(node) + '/api/providers');
export const reloadProviderEngines = () => jpost('/api/providers', { action: 'reload' });
// Modèles (groupés) & efforts DISPONIBLES, dérivés du binaire claude par le serveur (aucune liste
// figée) — cf. server/capabilities.js. Mémoïsé : une seule requête par chargement de page, partagée
// entre toutes les instances du sélecteur. Reset en cas d'échec pour permettre un nouvel essai.
// `node`: another machine's binary (multi-machine hub), memoised apart.
const _caps = new Map();
export const getCapabilities = (node = null) => {
  const key = node || '';
  if (!_caps.has(key)) _caps.set(key, jget(apiBase(node) + '/api/capabilities').catch((e) => { _caps.delete(key); throw e; }));
  return _caps.get(key);
};
// Connection profiles (profiles.json): { profiles: [{ id, label, kind, models, implicit }], errors }.
// Not memoized: the file is read on every call server-side, and an edit should show up on the next
// New session screen without a reload.
export const getProfiles = (node = null) => jget(apiBase(node) + '/api/profiles');
// The models a compatible profile's server offers (its /v1/models): { models, error? }.
// `{ action: 'add-account', label }`: a new profile with a Claude account of its own.
export const profilesAction = (body) => jpost('/api/profiles', body);
export const getProfileModels = (profile, node = null) => jget(apiBase(node) + '/api/profiles/models?profile=' + encodeURIComponent(profile));
// Réglages persistants de hooked (settings.json côté serveur, partagés entre navigateurs).
export const getSettings = (node = null) => jget(apiBase(node) + '/api/settings');
export const saveSettings = (patch) => jpost('/api/settings', patch);
// Gestion de la fenêtre 5 h (Settings → 5-hour window) : plan du jour + décision courante du
// planificateur ; le POST déclenche le ping tout de suite (bouton « Ping now »).

// Per-project status of the remote-control daemons (Settings → Remote control).
// Étiquettes de session persistées côté serveur (tags.json, partagées entre navigateurs).
export const getTags = () => jget('/api/tags');
export const saveTags = (id, tags) => jpost('/api/tags', { id, tags });
export const replaceTags = (map) => jpost('/api/tags', { replace: map });
export const suggestTags = (id) => jpost('/api/tags', { suggest: id });
// Per-session Deck metadata (session-meta.json server-side, shared across browsers):
// archived flag + snooze deadline. saveSessionMeta merge-patches one session.
export const getSessionMeta = () => jget('/api/session-meta');
export const saveSessionMeta = (id, patch) => jpost('/api/session-meta', { id, ...patch });
// Session groups: op = 'join' ({ target }) | 'leave' | 'mother' | 'rename' ({ name }).
export const sessionMetaOp = (op, id, extra = {}) => jpost('/api/session-meta', { op, id, ...extra });
export const getFolders = () => jget('/api/folders');
export const folderOp = (op, extra) => jpost('/api/folders', { op, ...extra });
// MCP servers of a project (health-checked list, scope, diagnostics) + the OAuth actions.
// `cwd` selects the project: project- and local-scope servers are per-directory.
// `profile`: the account of a connection profile (its own servers and connectors, plus the servers
// hooked adds for it) instead of the default account's (providers with the `profiles` capability).
// `node`: a session of another machine (multi-machine hub): its own config, through /n/<node>.
// `cached`: the last result at once; `check`: the health check of an engine that lists its config first.
export const getMcpServers = (cwd, provider, { cached = false, check = false, profile = '', node = null } = {}) => jget(apiBase(node) + '/api/mcp?cwd=' + encodeURIComponent(cwd || '')
  + (provider ? '&provider=' + encodeURIComponent(provider) : '') + (cached ? '&cached=1' : '') + (check ? '&check=1' : '')
  + (profile ? '&profile=' + encodeURIComponent(profile) : ''));
// Trace lens: tool-call spans grouped by turn, and one span's input/result on demand.
export const mcpAction = (body, node = null) => jpost(apiBase(node) + '/api/mcp', body);

// Signed-in Claude account (top bar avatar/menu) + the `claude auth login`/`logout` actions.
// `profile`: the account of a connection profile that has one of its own (default: the main one).
export const getAccount = (profile) => jget('/api/account' + (profile ? '?profile=' + encodeURIComponent(profile) : ''));
export const accountAction = (body) => jpost('/api/account', body);
// Sign-in of any provider whose engine has an `accounts` hook (pi's model providers, ACP agents).
export const getProviderAccounts = (provider, fresh = false) => jget('/api/provider-accounts?provider=' + encodeURIComponent(provider) + (fresh ? '&fresh=1' : ''));
export const providerAccountAction = (provider, body) => jpost('/api/provider-accounts', { provider, ...body });


// GitHub page: marks notification threads as done. → { ok, data: { done: [threadId…], error } }.

// Force a live-state resync: drops the volatile per-session bits derived from the SDK stream and
// rebuilds the list now instead of waiting for the poll. Returns state counts.
export const resync = () => jpost('/api/resync', {});

// Git du dépôt du serveur hooked lui-même (page Réglages) : état + branches + synchro.
export const getGit = () => jget('/api/git');
// Checkout d'une branche. strategy ∈ block (défaut) | stash | force. block + arbre sale → réponse
// { ok:false, dirty:true } (l'UI propose alors les boutons stash/force).
export const checkoutBranch = (branch, strategy) => jpost('/api/git', { action: 'checkout', branch, strategy });
// Efface la bannière « redémarrage nécessaire ».
export const dismissRestartNotice = () => jpost('/api/git', { action: 'dismiss-restart' });

// Version claude-code installée + méthode d'installation (garde sudo) + sessions live qui tournent
// une version plus ancienne (page Réglages). GET → { install, installed, outdated }.
export const getClaudeVersion = () => jget('/api/claude');
// Déclenche l'upgrade de claude. Ne lance jamais sudo : si le préfixe n'est pas inscriptible,
// renvoie { ok:false, needsSudo, warning, cmd } sans rien exécuter.
export const upgradeClaude = () => jpost('/api/claude', { action: 'upgrade' });
// Redémarre une session (kill + `claude --resume <id>`) pour qu'elle reparte sur la version installée.
export const restartClaudeSession = (id) => jpost('/api/claude', { action: 'restart', id });
// Resume a Claude session on another connection profile (account or server). `model` is required when
// either side is a compatible server; the server says so when it is missing.
export const moveSession = (id, profile, model, effort) => jpost('/api/claude', { action: 'move', id, profile, model: model || undefined, effort: effort || undefined });

export const reply = (id, text) => jpost('/api/reply', { id, text });
// Run on a shell block Claude proposed: `onOutput` receives the output while the command runs.
// Resolves like jpost once it has exited (cf. /api/run-command for the NDJSON it reads).
export async function runCommand(id, command, onOutput) {
  const r = await fetch('/api/run-command', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, command }) });
  if (!r.ok || !r.body) return { ok: false, status: r.status, data: await r.json().catch(() => ({})) };
  const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  let end = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const lines = (pending + value).split('\n');
    pending = lines.pop();
    for (const line of lines.filter(Boolean)) {
      const ev = JSON.parse(line);
      if (ev.done) end = ev;
      else onOutput(ev.output);
    }
  }
  return end ? { ok: end.ok, status: r.status, data: end } : { ok: false, status: r.status, data: { error: 'connection lost before the command ended' } };
}
// Réponse à un AskUserQuestion : on transmet les indices sélectionnés par question
// ([{ multi, indices }]) ; le serveur pilote le TUI au clavier plutôt que de taper les labels.
// `note` (optionnel) : annotations libres envoyées en message de suivi après la sélection cochée.
export const replyQuestion = (id, selections, note) => jpost('/api/reply', { id, selections, note });
// Act on a live ExitPlanMode plan: action ∈ approve | approve-auto | keep | keep-feedback.
// `feedback` (bundled review comments) is required for keep-feedback. Drives the TUI approval menu.
export const planAction = (id, action, feedback) => jpost('/api/plan', { id, action, feedback });
// Pull request approvals (request_pr_approval tool): the decision, with the edited title and body.
// `session` names the session the approval belongs to: an approval id alone names none, so on a
// multi-machine hub the request would stay here while the wait lives on the session's machine
// (server/remoteRoute.js routes on the session keys).
export const answerPrApproval = (id, decision, title, body, note = '', session = null) =>
  jpost('/api/pr-approval', { op: 'answer', id, decision, title, body, note, ...(session ? { session } : {}) });
// The branch's changes against its base, for the approval card.
export const getPrApprovalChanges = (id, session = null) =>
  jget('/api/pr-approval/changes?id=' + encodeURIComponent(id) + (session ? '&session=' + encodeURIComponent(session) : ''));
// `node`: the machine whose session the file goes to (it has to be on that machine's disk).
export const uploadImage = (dataUrl, node = null) => jpost(apiBase(node) + '/api/upload-image', { dataUrl });
// Any other attachment, as the raw body (XHR for upload progress). Resolves { ok, status, data }
// like jpost; `data.aborted` when `signal` fired.
export function uploadFile(file, { onProgress, signal, node = null } = {}) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', apiBase(node) + '/api/upload-file');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name || ''));
    if (onProgress) xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let d = {};
      try { d = JSON.parse(xhr.responseText); } catch (_) {}
      resolve({ ok: xhr.status < 300 && !!d.ok, status: xhr.status, data: d });
    };
    // A body over the server limit can get the connection cut before any answer.
    xhr.onerror = () => resolve({ ok: false, status: 0, data: { error: 'upload failed (network error, or file over the server limit)' } });
    xhr.onabort = () => resolve({ ok: false, status: 0, data: { aborted: true, error: 'cancelled' } });
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(file);
  });
}
// URL to open/download a file attached from the composer, by its absolute path on the server
// (on the machine `node` for another machine's session).
export const uploadUrl = (p, node = null) => apiBase(node) + '/api/upload?path=' + encodeURIComponent(p);
// URL to display an attached image (served from hooked's images dir) by its absolute path, on the
// machine `node` for another machine's session.
export const imageUrl = (p, node = null) => apiBase(node) + '/api/image?path=' + encodeURIComponent(p);
// URL to display/download a file delivered by SendUserFile. Served only if it appears in the
// session's (or sub-agent's) transcript SendUserFile calls — see /api/user-file.
export const userFileUrl = (session, agent, p) =>
  '/api/user-file?session=' + encodeURIComponent(session || '') +
  (agent ? '&agent=' + encodeURIComponent(agent) : '') +
  '&path=' + encodeURIComponent(p || '');
// URL to display a screenshot produced during a session. Served only if it appears as an image
// read or written by that session or one of its sub-agents — see /api/screenshot.
export const screenshotUrl = (session, p) =>
  '/api/screenshot?session=' + encodeURIComponent(session || '') + '&path=' + encodeURIComponent(p || '');
export const interrupt = (id) => jpost('/api/interrupt', { id });
export const setMode = (id, mode) => jpost('/api/mode', { id, mode });
// `force` confirms a model switch the server held because the prompt cache was still warm.
export const setModelEffort = (id, model, effort, force = false) => jpost('/api/model', { id, model, effort, force });
// `node`: launch on another machine (multi-machine hub, POST /n/<node>/api/launch).
export const launch = (payload, node = null) => jpost(apiBase(node) + '/api/launch', payload);
export const setSideQuest = (id, key, state) => jpost('/api/session-meta', { id, sideQuest: { key, state } });
export const reviewPrInSession = (url) => jpost('/api/github/review', { url });
export const approvePr = (url) => jpost('/api/github/approve', { url });
export const getWorktreeBases = (cwd, node = null) => jget(apiBase(node) + '/api/worktrees/bases?cwd=' + encodeURIComponent(cwd));
export const listWorktrees = ({ pr = true } = {}) => jget('/api/worktrees' + (pr ? '' : '?pr=0'));
// `node`: a worktree of another machine (multi-machine hub).
export const removeWorktree = (path, force = false, node = null) => jpost(apiBase(node) + '/api/worktrees', { action: 'remove', path, force });
// Folder browser (FolderPickerModal): subfolders of `path` on the machine that runs hooked.
export const listDirs = (path, hidden = false) =>
  jget('/api/dirs?path=' + encodeURIComponent(path || '') + (hidden ? '&hidden=1' : ''));
// Fork d'une session à partir d'un message (uuid de la bulle) : crée une branche
// indépendante (copie du préfixe du transcript) et la reprend dans une nouvelle session.
export const fork = (payload) => jpost('/api/fork', payload);
export const kill = (id) => jpost('/api/kill', { id });
// Met une session à la corbeille : déplace le transcript dans <projet>/bin/ (récupérable),
// la retire du dashboard. ≠ kill (qui termine le process de la session). Voir /api/delete.
export const deleteSession = (id) => jpost('/api/delete', { id });
// Corbeille : liste des sessions supprimées + restauration.
export const getTrash = () => jget('/api/trash');
export const restoreSession = (id) => jpost('/api/restore', { id });
// Auto-approbation des permissions d'outil pour une session : les demandes cessent d'être posées,
// les questions et les plans continuent d'arriver (cf. /api/auto-approve).
export const setAutoApprove = (id, on) => jpost('/api/auto-approve', { id, on });
export const openInEditor = (id) => jpost('/api/open-editor', { id });
export const openInGhostty = (id) => jpost('/api/open-ghostty', { id });

// ── Terminaux shell (PTY réels, cf. server/terminal.js) ────────────────────────────────────────
// Un terminal n'est PAS lié à une session Claude : il tourne dans le dossier d'un projet et lui
// survit. `sessionId` ne sert qu'à l'étiqueter pour le regrouper dans l'UI.
// `node`: a shell on another machine (multi-machine hub). A terminal id names no session, so these
// calls go through that machine's own API; the machine decides (its hub.json allow.terminal).
export const listTerminals = (sessionId, node = null) => jget(apiBase(node) + '/api/terminal' + (sessionId ? '?sessionId=' + encodeURIComponent(sessionId) : ''));
export const openTerminal = (cwd, sessionId, cols, rows, node = null) => jpost(apiBase(node) + '/api/terminal', { cwd, sessionId, cols, rows });
export const sendTerminalInput = (id, data, node = null) => jpost(apiBase(node) + '/api/terminal/input', { id, data });
export const resizeTerminal = (id, cols, rows, node = null) => jpost(apiBase(node) + '/api/terminal/resize', { id, cols, rows });
export const killTerminal = (id, node = null) => jpost(apiBase(node) + '/api/terminal/kill', { id });
export const terminalStreamUrl = (id, node = null) => apiBase(node) + '/api/terminal/stream?id=' + encodeURIComponent(id);

// Machines of a multi-machine hub (extensions/hub): { nodes: [{ id, label, status, … }] }.
export const getHubNodes = () => jget('/api/hub/nodes');

// Flux SSE PAR SESSION : avancement d'un tour au fil de l'eau (texte en cours, raisonnement, outil,
// état). Renvoie une fonction de fermeture. `onSnap` reçoit `{ live, state, busy, activity, text,
// thinking, tool, ended }` ; `live:false` = session non pilotée, rien ne viendra.
export function connectSessionStream(id, onSnap) {
  const es = new EventSource('/api/session/stream?id=' + encodeURIComponent(id));
  es.onmessage = (e) => { try { onSnap(JSON.parse(e.data)); } catch (_) {} };
  return () => es.close();
}

// Where the user's theme.css lives, and whether it exists yet.
export const getUserTheme = () => fetch('/api/theme.css', { cache: 'no-store' }).then((r) => ({
  file: decodeURIComponent(r.headers.get('x-theme-file') || ''),
  exists: r.headers.get('x-theme-exists') === '1',
}));

// Flux SSE : appelle onTick() à chaque « tick » poussé par le serveur.
export function connectSSE({ onTick, onOpen, onError, onExtensionWindow, onExtensionsChanged, onUserTheme }) {
  const es = new EventSource('/api/stream');
  es.addEventListener('extensionsChanged', () => onExtensionsChanged?.());
  es.addEventListener('extensionWindow', (e) => { try { onExtensionWindow?.(JSON.parse(e.data)); } catch (_) {} });
  es.addEventListener('userTheme', () => onUserTheme?.());
  es.onopen = () => onOpen && onOpen();
  es.onerror = () => onError && onError();
  es.onmessage = () => onTick && onTick();
  return es;
}
