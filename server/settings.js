/*
 * Réglages persistants de hooked (à distinguer des prefs par-navigateur en localStorage :
 * thème, largeurs de panneaux…). Stockés côté serveur dans un unique JSON (settings.json de
 * HOOKED_DIR) → partagés entre tous les navigateurs ET lisibles par le back.
 *
 * Two owners share the file. The core's keys are declared in DEFAULTS, validated by
 * sanitizeCore(). An extension's keys come from its own `settings.json` (server/settingsSchema.js),
 * registered by the extension registry, and belong to the settings only while the extension is
 * switched on. A key nobody owns right now (extension off, not loaded yet, uninstalled) is absent
 * from readSettings() but kept on disk, untouched, by writeSettings().
 */
import fs from 'node:fs';
import path from 'node:path';
import { HOME, HOOKED_DIR, LAUNCH_PERMISSION_MODES } from './config.js';
import { EDITOR_KEYS, DEFAULT_EDITOR } from '../src/lib/editors.js';
import { sanitizeProviders } from './providerConfig.js';
import { sanitizeExtensions, extensionOn, EXTENSION_ID } from '../src/lib/extensions.js';
import { resolveSetting } from './settingsSchema.js';
import { NAV_KEYS } from '../src/lib/nav.js';
import { DEFAULT_HIDDEN_MODELS, DEFAULT_HIDDEN_PI_MODELS, isHideableModel, isHideablePiModel } from '../src/lib/models.js';

const SETTINGS_FILE = path.join(HOOKED_DIR, 'settings.json');

// Optional controls of the session header's ⋯ menu. Each key is a boolean (true = shown); a key
// missing from the file is treated as true (forward-compatible).
const STATUS_BAR_KEYS = [
  'permissionMode', // permission-mode chips + auto-approve
  'modelEffort',    // model + effort control
  'focusBtn',       // Focus button
];

// Opt-in UI under test, so a half-finished feature can land on main without reaching anyone
// who has not switched it on. Each key is a boolean, false when missing.
const FEATURE_FLAGS = [
  'dockActions', // session actions (group, tags, pin, incognito, snooze, archive) at the bottom of the context panel
  'multiMachineDrive', // drive the sessions of another machine from the hub (the hub and node extensions, server/remoteRoute.js)
  'accessControl', // authentication: Settings → Access, the web sign-in, /api/auth/*, the exposure warning (cf. server/auth.js)
  'proxyAuth', // sign the owner in from an authenticating proxy's signed token (server/proxyAuth.js), on top of HOOKED_PROXY_AUTH_*
];

// Authentication of the HTTP API (cf. server/auth.js): 'off' = none (the historical behaviour),
// 'tokens' = every /api/* request needs a bearer token, 'login' = browser password + cookie, bearer
// tokens accepted too.
const AUTH_MODES = ['off', 'tokens', 'login'];

const DEFAULTS = {
  // Who may use the API (server/auth.js). 'off' by default: nothing changes until switched on.
  auth: 'off',
  // Locale (BCP-47) used by the composer's voice dictation (Web Speech API). E.g. fr-FR, en-US.
  speechLang: 'fr-FR',
  // Voice dictation on/off (composer mic button, Web Speech API). Default true: a settings.json
  // predating this key must not silently disable it for everyone.
  speechEnabled: true,
  // Synchro git du dépôt du serveur (cf. server/gitOps.js) : boucle de fond fetch + pull --ff-only.
  autoGitSync: false,
  // Après un pull qui change package-lock.json : redémarrer le service (→ run-dev.sh relance npm ci).
  gitAutoRestartOnLock: false,
  // Afficher la bannière « redémarrage nécessaire / effectué » dans l'UI (indépendant de l'auto-restart).
  gitRestartNotice: true,
  // Défauts pré-sélectionnés au lancement/à la reprise d'une session (formulaires Nouvelle session
  // et Resume). Chaîne vide = « hériter » : on retombe sur la config Claude Code de l'utilisateur
  // (~/.claude, cf. readClaudeDefaults) puis sur le défaut du sélecteur. defaultMode '' = hériter ;
  // 'default' = mode Normal explicite (aucun flag). Validés à l'écriture ; le lancement re-valide.
  defaultModel: '',
  defaultEffort: '',
  defaultMode: '',
  // Projet par défaut (cwd absolu) utilisé quand une session est lancée sans cwd — p.ex. depuis
  // un raccourci macOS (Quick Action) qui POST /api/launch avec seulement un prompt. '' = aucun ;
  // launchSession exige alors un cwd explicite comme avant.
  quickLaunchProject: '',
  // Instructions added after the agent's own system prompt in every new session (Claude: the SDK's
  // preset `append`; pi: --append-system-prompt). '' = none.
  systemPromptAppend: '',
  // Provider used by launches that name none (macOS Quick Action, PR review…): any provider id.
  defaultProvider: 'claude',
  // Provider of utility calls (digest, auto-tags, follow-ups, branch names; server/oneShot.js).
  // '' = the first one able to, Claude Code before pi.
  utilityProvider: '',
  // Providers (cf. server/providerConfig.js, docs/providers.md). Keyed by id; a bare string is the
  // enabled mode — 'auto' = detect the agent, 'on' = forced active, 'off' = hidden and not
  // launchable — and an object customises the provider (label, badge, colour, command, args, env,
  // model filters, defaults, capability overrides) or declares a new one on an engine
  // (`{ engine: 'acp', command: 'gemini', args: ['--experimental-acp'] }`).
  providers: { claude: 'auto', pi: 'auto' },
  // Compte (profil de connexion, cf. server/profiles.js) présélectionné dans « New session » et dont
  // la barre du haut montre les jauges hors d'une session. '' = le compte principal. Un id qui n'existe
  // plus est ignoré à la lecture côté interface, pas ici : le fichier de profils peut changer.
  defaultProfile: '',
  // Account per working directory ({ absolute dir: profile id }, 'default' = the main account): it
  // wins over defaultProfile for a session launched in that directory or below (cf. profileForDir).
  dirProfiles: {},
  // Projets épinglés en favori (cwd absolus) : remontés en tête du sélecteur de la Nouvelle session.
  // Liste de chemins absolus, dédupée/bornée. [] = aucun.
  favoriteProjects: [],
  // Visibility of the session header's optional ⋯ menu controls (all shown by default).
  statusBar: Object.fromEntries(STATUS_BAR_KEYS.map((k) => [k, true])),
  // Éditeur de code préféré : clé du registre src/lib/editors.js ('vscode', 'zed'…). Sert aux
  // liens « open in editor » de la lentille Ship (côté client) et à l'ouverture du dossier projet
  // par le serveur (CLI de l'éditeur).
  editor: DEFAULT_EDITOR,
  // Page d'accueil (espace ouvert à froid au chargement) : 'deck' ou une clé de nav.
  defaultPage: 'deck',
  // Onglets de navigation visibles à côté du Deck (paramétrable). Unset, the core's pages plus the
  // extension pages whose manifest says `page.defaultNav` (defaultNavTabs()).
  navTabs: ['sessions'],
  // Extensions switched on or off (docs/extensions.md): id → bool. Missing = the manifest's default.
  extensions: {},
  // Read-only mirror of `extensions`, for Android until its own migration.
  modules: {},
  // Versions de modèle masquées des sélecteurs (liste noire, cf. src/lib/models.js). Défaut : les
  // vieilles générations. [] = tout afficher. Purement cosmétique : un modèle masqué reste valide
  // au lancement, et le modèle courant d'une session reste toujours affiché.
  hiddenModels: [...DEFAULT_HIDDEN_MODELS],
  // Same, for the pi provider's catalogue (`pi --list-models`). Empty by default: pi's list
  // is short and versioned by the catalog itself, there is no legacy generation to retire.
  hiddenPiModels: [...DEFAULT_HIDDEN_PI_MODELS],
  // Auto-compact (cf. server/agent.js → shouldAutoCompact): /compact a driven session left waiting
  // for the user just before its prompt cache expires. Off by default — a compaction is lossy.
  // `minContextK`: only sessions whose context is at least this many thousand tokens; below it a
  // cold resume is cheap anyway, and compacting would lose the thread for nothing.
  autoCompact: { enabled: false, minContextK: 100 },
  // Prompt-cache countdown on the session sidebar rows. `display`: 'badge' = beside the elapsed
  // time, 'replace' = in its place. `windowMin`: shown only in the cache's last N minutes, 0 = always.
  sidebarCache: { display: 'badge', windowMin: 15 },
  // New-worktree launches (server/worktrees.js). location '' = HOOKED_DIR/worktrees.
  worktrees: { location: '', autoName: true, nameInstructions: '' },
  featureFlags: Object.fromEntries(FEATURE_FLAGS.map((k) => [k, false])),
  sessionSchedules: true,
};

// The core pages of the navigation (src/lib/nav.js); extensions bring the others.
const NAV_PAGES = NAV_KEYS;
const DEFAULT_PAGES = ['deck', ...NAV_PAGES];
// Core pages that no longer exist: an old settings file must not keep pointing at them. Any other
// unknown key may be an extension's page, which settings.js cannot check against the registry.
const RETIRED_PAGES = ['search'];
const maybeExtensionPage = (k) => typeof k === 'string' && !NAV_PAGES.includes(k) && !RETIRED_PAGES.includes(k) && EXTENSION_ID.test(k);

// Learning used to hide behind the `learning` feature flag, and to be on once the flag was (unless
// `modules` switched it off). It is now an extension that is off by default: until the extension's
// own switch is set, that state carries over, and a `modules.learning` left true by the old
// "on unless false" mirror no longer turns it on alone.
function learningFromFlag(o) {
  if (o.featureFlags?.learning === true) return { learning: o.modules?.learning !== false };
  return o.modules?.learning === true ? { learning: false } : {};
}

// The hub and node extensions used to hide behind the `multiMachine` feature flag (modules `hub`
// and `node`, on once the flag was unless switched off). They are now extensions that are off by
// default: until their own switch is set, that state carries over.
// Without the flag, a `modules.hub` / `modules.node` left true (a mirror of the module defaults)
// turns nothing on, as for Learning: the machine never became a hub or a node without the flag.
function multiMachineFromFlag(o) {
  if (o.featureFlags?.multiMachine !== true) {
    return Object.fromEntries(['hub', 'node'].filter((id) => o.modules?.[id] === true).map((id) => [id, false]));
  }
  return { hub: o.modules?.hub !== false, node: o.modules?.node !== false };
}

// The core's keys of an arbitrary object (file or client payload), safe and complete.
function sanitizeCore(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  // Settings written before extensions existed only have `modules`.
  const extensions = sanitizeExtensions({ ...o.modules, ...learningFromFlag(o), ...multiMachineFromFlag(o), ...o.extensions });
  // statusBar : objet key→boolean ; toute clé absente vaut true (forward-compatible).
  const rawSb = o.statusBar && typeof o.statusBar === 'object' ? o.statusBar : {};
  const statusBar = Object.fromEntries(STATUS_BAR_KEYS.map((k) => [k, rawSb[k] !== false]));
  // Défauts de session : '' (hériter) autorisé. Modèle → charset de --model ; effort → alpha ;
  // mode → liste blanche du lancement. Tout inconnu retombe sur '' (hériter).
  const defaultModel = typeof o.defaultModel === 'string' && /^[a-z0-9-]{1,60}$/i.test(o.defaultModel) ? o.defaultModel : '';
  const defaultEffort = typeof o.defaultEffort === 'string' && /^[a-z]{1,20}$/.test(o.defaultEffort) ? o.defaultEffort : '';
  const defaultMode = LAUNCH_PERMISSION_MODES.includes(o.defaultMode) ? o.defaultMode : '';
  // quickLaunchProject : chemin absolu ou '' (aucun). L'existence du dossier n'est PAS vérifiée ici
  // (le disque peut varier dans le temps) — launchSession valide le dossier au lancement.
  const quickLaunchProject =
    typeof o.quickLaunchProject === 'string' && o.quickLaunchProject.startsWith('/')
      ? o.quickLaunchProject.slice(0, 4096)
      : '';
  const systemPromptAppend = typeof o.systemPromptAppend === 'string' ? o.systemPromptAppend.trim().slice(0, 20_000) : '';
  // providers: built-ins always present (bare mode string when not customised), custom entries
  // kept when they name an engine. defaultProvider: any configured id, else 'claude'.
  const providers = sanitizeProviders(o.providers);
  const defaultProvider = typeof o.defaultProvider === 'string' && providers[o.defaultProvider] ? o.defaultProvider : 'claude';
  const utilityProvider = typeof o.utilityProvider === 'string' && providers[o.utilityProvider] ? o.utilityProvider : '';
  // defaultProfile : id de profil (même charset que profiles.json) ou '' (le compte principal).
  const defaultProfile = typeof o.defaultProfile === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(o.defaultProfile) ? o.defaultProfile : '';
  const dirProfiles = o.dirProfiles && typeof o.dirProfiles === 'object' && !Array.isArray(o.dirProfiles)
    ? Object.fromEntries(Object.entries(o.dirProfiles)
      .filter(([d, p]) => d.startsWith('/') && d.length <= 4096 && typeof p === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(p))
      .slice(0, 64))
    : {};
  // favoriteProjects : chemins absolus, dédupés, bornés. L'existence du dossier n'est PAS vérifiée ici.
  const favProjects = Array.isArray(o.favoriteProjects)
    ? [...new Set(o.favoriteProjects.filter((p) => typeof p === 'string' && p.startsWith('/')).map((p) => p.slice(0, 4096)))].slice(0, 64)
    : [];
  // speechLang: BCP-47 locale (lang or lang-REGION…). Anything else falls back to the default.
  const speechLang =
    typeof o.speechLang === 'string' && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(o.speechLang)
      ? o.speechLang
      : 'fr-FR';
  // hiddenModels : liste de versions concrètes (jamais un alias de famille), dédupée et bornée.
  // ABSENT ≠ VIDE : un settings.json antérieur à cette clé doit hériter du défaut (sinon la
  // fonctionnalité ne s'appliquerait à personne), tandis qu'un `[]` explicite signifie bien
  // « tout afficher » et doit être respecté.
  const hiddenModels = o.hiddenModels === undefined
    ? [...DEFAULT_HIDDEN_MODELS]
    : (Array.isArray(o.hiddenModels) ? [...new Set(o.hiddenModels.filter(isHideableModel))].slice(0, 64) : []);
  // hiddenPiModels : ids du catalogue pi. Même règle « ABSENT ≠ VIDE » que hiddenModels ; seule la
  // forme de l'id est validée (pi n'a pas de grammaire de version, cf. src/lib/models.js).
  const hiddenPiModels = o.hiddenPiModels === undefined
    ? [...DEFAULT_HIDDEN_PI_MODELS]
    : (Array.isArray(o.hiddenPiModels) ? [...new Set(o.hiddenPiModels.filter(isHideablePiModel))].slice(0, 128) : []);
  const rawAc = o.autoCompact && typeof o.autoCompact === 'object' ? o.autoCompact : {};
  const autoCompact = {
    enabled: !!rawAc.enabled,
    minContextK: Number.isInteger(rawAc.minContextK) && rawAc.minContextK >= 0 && rawAc.minContextK <= 1000
      ? rawAc.minContextK
      : DEFAULTS.autoCompact.minContextK,
  };
  const rawSc = o.sidebarCache && typeof o.sidebarCache === 'object' ? o.sidebarCache : {};
  const sidebarCache = {
    display: rawSc.display === 'replace' ? 'replace' : 'badge',
    windowMin: Number.isInteger(rawSc.windowMin) && rawSc.windowMin >= 0 && rawSc.windowMin <= 60
      ? rawSc.windowMin
      : DEFAULTS.sidebarCache.windowMin,
  };
  const rawWt = o.worktrees && typeof o.worktrees === 'object' ? o.worktrees : {};
  const wtLoc = typeof rawWt.location === 'string' ? rawWt.location.trim() : '';
  const worktrees = {
    location: /^(\/|~\/|~$)/.test(wtLoc) ? wtLoc.slice(0, 4096) : '',
    autoName: rawWt.autoName === undefined ? true : !!rawWt.autoName,
    nameInstructions: typeof rawWt.nameInstructions === 'string' ? rawWt.nameInstructions.slice(0, 2000) : '',
  };
  const rawFf = o.featureFlags && typeof o.featureFlags === 'object' ? o.featureFlags : {};
  const featureFlags = Object.fromEntries(FEATURE_FLAGS.map((k) => [k, rawFf[k] === true]));
  return {
    auth: AUTH_MODES.includes(o.auth) ? o.auth : 'off',
    autoGitSync: !!o.autoGitSync,
    gitAutoRestartOnLock: !!o.gitAutoRestartOnLock,
    // Défaut à true : une config antérieure à cette clé ne doit pas la forcer à false.
    gitRestartNotice: o.gitRestartNotice === undefined ? true : !!o.gitRestartNotice,
    statusBar,
    defaultModel,
    defaultEffort,
    defaultMode,
    quickLaunchProject,
    systemPromptAppend,
    defaultProvider,
    utilityProvider,
    providers,
    defaultProfile,
    dirProfiles,
    favoriteProjects: favProjects,
    autoCompact,
    sidebarCache,
    worktrees,
    featureFlags,
    // Scheduled tasks inside a session (server/sessionSchedules.js): /later, the dock card and the
    // agent's schedule tools. On by default, out of featureFlags so a stored false flag does not keep it off.
    sessionSchedules: o.sessionSchedules === undefined ? true : !!o.sessionSchedules,
    speechLang,
    speechEnabled: o.speechEnabled === undefined ? true : !!o.speechEnabled,
    editor: EDITOR_KEYS.includes(o.editor) ? o.editor : DEFAULT_EDITOR,
    defaultPage: DEFAULT_PAGES.includes(o.defaultPage) || maybeExtensionPage(o.defaultPage) ? o.defaultPage : 'deck',
    hiddenModels,
    hiddenPiModels,
    extensions,
    // Android still reads `modules`: it mirrors the extensions until its own migration.
    modules: { ...extensions },
    navTabs: Array.isArray(o.navTabs)
      // Known keys in canonical order, then extension pages, which the server cannot check here.
      ? [...NAV_PAGES.filter((k) => o.navTabs.includes(k)), ...o.navTabs.filter(maybeExtensionPage)]
      : defaultNavTabs(),
  };
}

// ── Extension keys ──────────────────────────────────────────────────────────────────────────────

// id → { on (the manifest's default switch), spec (its settings.json), nav ({ key, order } when its
// page is in the default navigation) }. Filled by server/extensions.js; pinned on globalThis since
// Vite re-executes this module after a change in `npm run live`.
const EXT = (globalThis[Symbol.for('hooked.settings.extensions')] ??= new Map());
// Written settings, for the registry (an extension's applySettings). Pinned for the same reason.
const LISTENERS = (globalThis[Symbol.for('hooked.settings.listeners')] ??= new Set());
// Core objects that are maps (entries come and go): the disk's entries are not carried over.
const MAP_KEYS = new Set(['providers', 'extensions', 'modules']);

const isPlain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const segments = (key) => key.split('.');
const samePrefix = (a, b) => { const x = segments(a); const y = segments(b); return x.slice(0, y.length).join('.') === y.slice(0, x.length).join('.'); };

function getPath(o, key) {
  const [a, b] = segments(key);
  if (b === undefined) return o?.[a];
  return o?.[a] && typeof o[a] === 'object' ? o[a][b] : undefined;
}

function setPath(o, key, v) {
  const [a, b] = segments(key);
  if (b === undefined) { o[a] = v; return; }
  if (!isPlain(o[a])) o[a] = {};
  o[a][b] = v;
}

// The default navigation: the core's pages, then the extension pages that ask to be in it, in
// navigation order. Listed whether the extension is on or not, as the fixed list always was.
function defaultNavTabs() {
  const ext = [...EXT.values()].map((x) => x.nav).filter(Boolean).sort((a, b) => a.order - b.order || a.key.localeCompare(b.key));
  return [...DEFAULTS.navTabs, ...ext.map((n) => n.key)];
}

// A key an extension may not declare: one of the core's, inside a core value that is not an object,
// or overlapping a key another extension declares.
function keyClash(id, key) {
  const [a, b] = segments(key);
  if (a in DEFAULTS) {
    if (b === undefined) return `setting "${key}" is one of hooked's`;
    if (!isPlain(DEFAULTS[a]) || MAP_KEYS.has(a)) return `setting "${key}": hooked's "${a}" takes no extension key`;
    if (b in DEFAULTS[a]) return `setting "${key}" is one of hooked's`;
  }
  for (const [other, x] of EXT) {
    if (other === id) continue;
    const hit = Object.keys(x.spec).find((k) => samePrefix(k, key));
    if (hit) return `setting "${key}" overlaps "${hit}" of ${other}`;
  }
  return null;
}

// → null, or the reason the extension cannot have these keys (it is then not loaded).
function registerExtensionSettings(id, { on = true, spec = {}, nav = null } = {}) {
  for (const key of Object.keys(spec)) { const e = keyClash(id, key); if (e) return e; }
  EXT.set(id, { on: on !== false, spec, nav });
  return null;
}

function unregisterExtensionSettings(id) {
  EXT.delete(id);
}

const ownerOn = (id, x, settings) => extensionOn(settings, id, x.on);

// The keys enabled extensions own in `settings` (the result of sanitize), by extension id.
function ownedKeys(settings) {
  return [...EXT].filter(([id, x]) => ownerOn(id, x, settings)).flatMap(([, x]) => Object.keys(x.spec));
}

// The core's keys, then those of every extension switched on, read from the same raw object.
function sanitize(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const out = sanitizeCore(o);
  for (const [id, x] of [...EXT].sort(([a], [b]) => a.localeCompare(b))) {
    if (!ownerOn(id, x, out)) continue;
    for (const [key, e] of Object.entries(x.spec)) setPath(out, key, resolveSetting(e, getPath(o, key)));
  }
  return out;
}

// What the file keeps besides the owned keys: every top-level key nobody owns, and inside an object,
// the sub-keys nobody owns (an extension's `parent.name` while it is off), as they are on disk.
function withUnowned(merged, disk) {
  const file = { ...merged };
  for (const [k, v] of Object.entries(disk)) {
    if (!(k in file)) file[k] = v;
    else if (isPlain(v) && isPlain(file[k]) && !MAP_KEYS.has(k)) {
      const kept = Object.entries(v).filter(([sub]) => !(sub in file[k]));
      if (kept.length) file[k] = { ...file[k], ...Object.fromEntries(kept) };
    }
  }
  return file;
}

// Where a session launched without a folder runs: the Default folder setting, else
// HOOKED_WORKSPACE_DIR (the container image sets it), else ~/hooked-workspace. Not under ~/.claude:
// Claude Code guards writes there.
function workspaceDir(settings = readSettings()) {
  return settings.quickLaunchProject || process.env.HOOKED_WORKSPACE_DIR || path.join(HOME, 'hooked-workspace');
}

// The account set for a working directory (`dirProfiles`): the deepest configured ancestor of
// `cwd` wins, so ~/dev/lucca/api inherits ~/dev/lucca's account unless it has its own.
// → the profile id, or '' when none applies.
function profileForDir(dirProfiles, cwd) {
  if (!cwd || !dirProfiles) return '';
  let best = '';
  for (const dir of Object.keys(dirProfiles)) {
    if ((cwd === dir || cwd.startsWith(dir.endsWith('/') ? dir : dir + '/')) && dir.length > best.length) best = dir;
  }
  return best ? dirProfiles[best] : '';
}

function readDisk() {
  try {
    const v = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return isPlain(v) ? v : {};
  } catch (_) {
    return {};
  }
}

// Lit les réglages (défauts si le fichier est absent/illisible). Pas de cache : lecture directe
// à chaque appel — le fichier est minuscule et rarement lu (au chargement de page).
function readSettings() {
  return sanitize(readDisk());
}

// Fusionne un patch partiel avec les réglages courants, valide, écrit, renvoie le résultat complet.
// A key of an extension that is off is ignored, and what the disk holds for it stays as it is.
function writeSettings(patch) {
  const p = patch && typeof patch === 'object' ? { ...patch } : {};
  const disk = readDisk();
  const current = sanitize(disk);
  // A client that only knows `modules` (Android) switches extensions through it.
  if (p.modules) p.extensions = { ...current.extensions, ...p.modules, ...p.extensions };
  // A client may hold a view from before an extension was on: its patch of a core object then
  // lacks the extension's key inside it, which keeps its value instead of falling back to the default.
  for (const key of ownedKeys(current)) {
    const [a, b] = segments(key);
    if (b !== undefined && isPlain(p[a]) && !(b in p[a]) && getPath(current, key) !== undefined) p[a] = { ...p[a], [b]: getPath(current, key) };
  }
  // The disk's unowned keys are in the input too: an extension switched on by this patch gets its
  // values back, not its defaults.
  const merged = sanitize({ ...withUnowned(current, disk), ...p });
  const file = withUnowned(merged, disk);
  // Unset, the default navigation follows the extensions loaded; written once, it is the user's.
  if (!('navTabs' in disk) && !('navTabs' in p)) delete file.navTabs;
  try {
    fs.mkdirSync(HOOKED_DIR, { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(file, null, 2) + '\n');
  } catch (e) {
    throw new Error('settings.json write failed: ' + (e.message || e));
  }
  for (const fn of LISTENERS) {
    try { fn(current, merged); } catch (e) { console.error('[hooked] settings listener: ' + (e?.message || e)); }
  }
  return merged;
}

function onSettingsWritten(fn) {
  LISTENERS.add(fn);
  return () => LISTENERS.delete(fn);
}

// The keys `id` declares, with their values in `settings` (empty while it is off): ctx.settings().
function ownSettings(id, settings = readSettings()) {
  const x = EXT.get(id);
  if (!x || !ownerOn(id, x, settings)) return {};
  return Object.fromEntries(Object.keys(x.spec).map((k) => [k, getPath(settings, k)]));
}

// A patch keyed by the keys `id` declares (`warmup`, `worktrees.cleanup`), written like
// POST /api/settings. Any other key is an error, not a silent drop.
function writeOwnSettings(id, values) {
  const x = EXT.get(id);
  if (!x) throw new Error(`extension ${id} declares no settings`);
  const keys = Object.keys(values || {});
  const undeclared = keys.filter((k) => !(k in x.spec));
  if (undeclared.length) throw new Error(`extension ${id} does not declare the setting${undeclared.length > 1 ? 's' : ''} ${undeclared.join(', ')} (settings.json)`);
  const current = readSettings();
  const p = {};
  for (const k of keys) {
    const [a, b] = segments(k);
    if (b === undefined) p[a] = values[k];
    else p[a] = { ...(isPlain(p[a]) ? p[a] : isPlain(current[a]) ? current[a] : {}), [b]: values[k] };
  }
  return writeSettings(p);
}

// The schema entry of one of `id`'s keys (the form validates against it).
function extensionSettingSpec(id) {
  return EXT.get(id)?.spec || null;
}

export {
  SETTINGS_FILE, AUTH_MODES, DEFAULTS as SETTINGS_DEFAULTS, readSettings, writeSettings, sanitize as sanitizeSettings, workspaceDir, profileForDir,
  registerExtensionSettings, unregisterExtensionSettings, onSettingsWritten, ownSettings, writeOwnSettings, extensionSettingSpec, defaultNavTabs,
};
