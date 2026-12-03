<script>
  import { untrack, onMount, tick } from 'svelte';
  import { data, ui, settings, updateSettings, loadProviders, openModal, setTheme, setScheme, setCorners, setInterface, loadSessions, allTags, tagUsage, deleteTag } from '#lib/state.svelte.js';
  import { tagColor } from '#lib/format.js';
  import { resync, getGit, checkoutBranch, dismissRestartNotice, getClaudeVersion, upgradeClaude, restartClaudeSession, getProviderOptions, listWorktrees, removeWorktree, getUserTheme, getAuthSession, setAuthPassword, getAuthTokens, createAuthToken, revokeAuthToken, getPairCodes, createPairCode, cancelPairCode, logout } from '#lib/api.js';
  import { pickFolder } from '#lib/folderPicker.js';
  import { COMPACT_LEAD_MS, CACHED_READ_SHARE } from '#lib/promptCache.js';
  import { knownProjects } from '#lib/projects.js';
  import { getAllBindings, setBinding, resetBinding, resetAll as resetAllShortcuts, formatKeys, keysFromEvent } from '#lib/shortcuts.js';
  import { navTabsWith, pageAvailable } from '#lib/nav.js';
  import { extensions, extensionTabs } from '#lib/extensions.svelte.js';
  import ExtensionSettings from '#lib/components/ExtensionSettings.svelte';
  import ExtensionSection from '#lib/components/ExtensionSection.svelte';
  import ModelEffort from '#lib/components/ModelEffort.svelte';
  import Icon from '#lib/components/Icon.svelte';
  import ProvidersSettings from '#lib/components/ProvidersSettings.svelte';
  import { usesClaudeAccount, anyProviderCan, providerListAll } from '#lib/providers.js';
  import { EDITORS } from '#lib/editors.js';
  import { fold, findTermRanges } from '#lib/textMatch.js';
  import { highlightsSupported } from '#lib/codeHit.js';

  // Navigation de section (rail gauche collant). Chaque entrée pointe l'id d'une carte ;
  // les cartes secondaires appartiennent à la section la plus proche au-dessus.
  const NAV = [
    { id: 'pset-appearance', label: 'Appearance' },
    { id: 'pset-sidebar', label: 'Sidebar' },
    { id: 'pset-editor', label: 'Editor' },
    { id: 'pset-speech', label: 'Voice dictation' },
    { id: 'pset-new', label: 'New session defaults' },
    { id: 'pset-models', label: 'Models' },
    { id: 'pset-project', label: 'Default project' },
    { id: 'pset-prompt', label: 'System prompt' },
    { id: 'pset-autocompact', label: 'Auto-compact' },
    { id: 'pset-live', label: 'Live state' },
    { id: 'pset-claude', label: 'Claude Code' },
    { id: 'pset-git', label: 'Git' },
    { id: 'pset-worktrees', label: 'Worktrees' },
    { id: 'pset-tags', label: 'Tags' },
    { id: 'pset-shortcuts', label: 'Keyboard shortcuts' },
    { id: 'pset-access', label: 'Access' },
    { id: 'pset-extensions', label: 'Extensions' },
    { id: 'pset-interface', label: 'Interface' },
    { id: 'pset-flags', label: 'Feature flags' },
  ];
  // Locales offered for voice dictation (Web Speech API). Recognition quality depends on the
  // browser's own support for the chosen language.
  const SPEECH_LOCALES = [
    { key: 'fr-FR', label: 'Français (France)' },
    { key: 'fr-CA', label: 'Français (Canada)' },
    { key: 'en-US', label: 'English (US)' },
    { key: 'en-GB', label: 'English (UK)' },
    { key: 'es-ES', label: 'Español (España)' },
    { key: 'de-DE', label: 'Deutsch' },
    { key: 'it-IT', label: 'Italiano' },
    { key: 'pt-PT', label: 'Português' },
    { key: 'nl-NL', label: 'Nederlands' },
  ];
  let activeSec = $state(NAV[0].id);
  // Claude-only cards (Claude Code, auto-compact…) are hidden when nothing uses the Claude account —
  // pi-only install. Claude through pi still does (the bridge runs Claude Code on that account), with
  // the claude provider off. An extension's section hides when no enabled provider has the
  // capability it requires (`requiresCapability`: Remote control, 5-hour window need 'account').
  const claudeAccount = $derived(usesClaudeAccount(data.providers, data.providerList));
  const CLAUDE_ONLY_SECS = new Set(['pset-claude']);
  // Settings sections of the active extensions (contributes.settingsSection), after the default
  // project card, by `order`. Their card id is `pset-<id>`.
  const extSections = $derived(extensions.list.filter((e) => e.active && e.settingsModule
    && anyProviderCan(data.providers, e.requiresCapability, data.providerList) && anyProviderCan(data.providers, e.settingsSection.requiresCapability, data.providerList))
    .sort((a, b) => (a.settingsSection.order ?? 1000) - (b.settingsSection.order ?? 1000) || a.id.localeCompare(b.id)));
  const navAll = $derived.by(() => {
    const at = NAV.findIndex((n) => n.id === 'pset-project') + 1;
    return [...NAV.slice(0, at), ...extSections.map((e) => ({ id: 'pset-' + e.id, label: e.settingsSection.title })), ...NAV.slice(at)];
  });
  // Settings → Access exists while the accessControl flag is on, or while auth is on whatever the flag.
  const accessOn = $derived(settings.featureFlags?.accessControl === true || (settings.auth || 'off') !== 'off');
  const navVisible = $derived((claudeAccount ? navAll : navAll.filter((n) => !CLAUDE_ONLY_SECS.has(n.id))).filter((n) => accessOn || n.id !== 'pset-access'));

  // Auto-compact (cf. server/agent.js → shouldAutoCompact); the figures come from the cache model.
  const ac = $derived(settings.autoCompact || {});
  const saveAutoCompact = (patch) => updateSettings({ autoCompact: { ...settings.autoCompact, ...patch } });
  const wtSet = $derived(settings.worktrees || {});
  const saveWorktrees = (patch) => updateSettings({ worktrees: { ...settings.worktrees, ...patch } });
  let wtList = $state(null);
  let wtLocation = $state('');
  let wtScanning = $state(false);
  let wtBusy = $state(null);
  let wtStatus = $state('');
  async function scanWorktrees() {
    wtScanning = true;
    try { const r = await listWorktrees(); wtList = r.worktrees; wtLocation = r.location; }
    catch (e) { wtStatus = '✗ ' + e.message; }
    wtScanning = false;
  }
  async function dropWorktree(w, force = false) {
    if (!force && !confirm(`Remove ${w.path}?` + (w.merged ? '' : `\nBranch ${w.branch || '(detached)'} has commits the base does not; it is kept.`))) return;
    wtBusy = w.path;
    const res = await removeWorktree(w.path, force).catch((e) => ({ ok: false, data: { error: e.message } }));
    wtBusy = null;
    if (res.ok) { wtList = wtList.filter((x) => x.path !== w.path); wtStatus = '✓ removed ' + w.path + (res.data.branchDeleted ? ' and its branch' : ''); }
    else if (res.data.dirty) { if (confirm(`${res.data.error}. Discard them and remove?`)) dropWorktree(w, true); }
    else wtStatus = '✗ ' + (res.data.error || 'failed');
  }
  const wtShort = (p) => p.replace(/^\/Users\/[^/]+|^\/home\/[^/]+/, '~');
  // An extension that removed worktrees (worktree-cleanup) says so: a list on screen is rescanned.
  onMount(() => {
    const rescan = () => { if (wtList) scanWorktrees(); };
    window.addEventListener('hooked:worktrees-changed', rescan);
    return () => window.removeEventListener('hooked:worktrees-changed', rescan);
  });
  const saveSidebarCache = (patch) => updateSettings({ sidebarCache: { ...settings.sidebarCache, ...patch } });
  const AC_LEAD_MIN = Math.round(COMPACT_LEAD_MS / 60000);
  const AC_READ_PCT = Math.round(CACHED_READ_SHARE * 100);
  // Tag deletion is two-click (arm → confirm) to avoid removing a tag from every session by mistake.
  let confirmTag = $state(null);
  function removeTag(tag) {
    if (confirmTag !== tag) { confirmTag = tag; return; }
    deleteTag(tag);
    confirmTag = null;
  }
  function goTo(id) {
    activeSec = id;
    let el = document.getElementById(id);
    // While searching, the section's own card may be filtered out → land on its first visible card.
    while (el?.hidden && el.nextElementSibling && !el.nextElementSibling.hasAttribute('data-sec')) el = el.nextElementSibling;
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  // scroll-spy : la section dont le haut franchit la bande supérieure devient active.
  onMount(() => {
    const root = document.getElementById('view-settings');
    if (!root) return;
    spy = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) activeSec = e.target.id;
    }, { root, rootMargin: '-8% 0px -80% 0px', threshold: 0 });
    root.querySelectorAll('[data-sec]').forEach((s) => spy.observe(s));
    return () => spy.disconnect();
  });
  let spy = null;
  // Extension sections come and go with the list: observe the cards they add.
  $effect(() => {
    extSections;
    tick().then(() => document.getElementById('view-settings')?.querySelectorAll('[data-sec]').forEach((s) => spy?.observe(s)));
  });

  // ── Search ────────────────────────────────────────────────────────────────────────────────────
  // Filters the cards on their RENDERED text (title, hints, checkbox / chip / option labels,
  // shortcut names, tags, model versions…) prefixed with the label of the section they belong
  // to, so both a category ("Appearance") and one buried setting ("stash", "haiku") are found.
  // Reading the DOM instead of a hand-kept keyword index keeps every new control searchable for
  // free. Cards are hidden with the `hidden` attribute — Svelte never touches it here, so the two
  // don't fight. A MutationObserver re-applies the filter when a card's content shows up
  // asynchronously (model list, claude version, tags…), otherwise a query typed before the load
  // would keep that card hidden for good. All terms must match (AND), accents/case are ignored.
  let query = $state('');
  let cardsEl = $state(null);
  let navEl = $state(null);
  let matchSecs = $state.raw(null);   // null = no filter ; Set<section id> with ≥1 visible card
  let matchCount = $state(0);
  const termsOf = (q) => fold(q).split(/\s+/).filter(Boolean);
  const NAV_LABEL = $derived(Object.fromEntries(navAll.map((n) => [n.id, fold(n.label)])));
  function applyFilter() {
    if (!cardsEl) return;
    const cards = [...cardsEl.querySelectorAll('.card')];
    const terms = termsOf(query);
    if (!terms.length) {
      for (const c of cards) c.hidden = false;
      matchSecs = null; matchCount = cards.length;
      return;
    }
    const secs = new Set();
    let sec = '', n = 0;
    for (const c of cards) {
      if (c.hasAttribute('data-sec')) sec = c.id;
      const hay = (NAV_LABEL[sec] || '') + ' ' + fold(c.textContent || '');
      const ok = terms.every((t) => hay.includes(t));
      c.hidden = !ok;
      if (ok) { n++; if (sec) secs.add(sec); }
    }
    matchSecs = secs; matchCount = n;
    if (n && !secs.has(activeSec)) activeSec = secs.values().next().value;
  }
  // Only `query` / `cardsEl` are tracked: applyFilter also reads `activeSec` (scroll-spy), which
  // must not re-run the filter on every scroll.
  $effect(() => { query; cardsEl; untrack(applyFilter); });
  onMount(() => {
    // Attributes are deliberately not observed: applyFilter sets `hidden` itself.
    const mo = new MutationObserver(() => { if (query) applyFilter(); });
    mo.observe(cardsEl, { childList: true, characterData: true, subtree: true });
    return () => mo.disconnect();
  });
  // Paint every copy of the typed terms — visible cards and rail labels — with the CSS Custom
  // Highlight API, as DiffView does for its occurrence echo: no node is added or split, so Svelte's
  // text-node references stay valid and the MutationObserver above is never tripped. It keys on
  // `matchSecs` rather than running inside applyFilter so it sees the rail AFTER Svelte re-rendered
  // it (a section that comes back gets its label painted too); applyFilter builds a fresh Set per
  // pass, so an observer-triggered re-filter over new content repaints as well. No API → no paint.
  const HL = 'settings-search';
  $effect(() => {
    query; matchSecs; cardsEl; navEl;
    if (!highlightsSupported()) return;
    const terms = termsOf(query);
    if (!terms.length || !cardsEl) { CSS.highlights.delete(HL); return; }
    const ranges = [];
    const roots = [...(navEl?.querySelectorAll('a') ?? []), ...cardsEl.querySelectorAll('.card:not([hidden])')];
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node; (node = walker.nextNode()); ) {
        for (const [s, e] of findTermRanges(node.nodeValue, terms)) {
          const r = new Range();
          r.setStart(node, s); r.setEnd(node, e);
          ranges.push(r);
        }
      }
    }
    CSS.highlights.set(HL, new Highlight(...ranges));
    return () => CSS.highlights.delete(HL);
  });

  // Optional controls of the session header's ⋯ menu that can be hidden (mirror of server/settings.js).
  const STATUS_BAR_META = {
    permissionMode: { label: 'Permission-mode control (Normal / Auto / Plan) and auto-approve' },
    modelEffort:    { label: 'Model / effort control' },
    focusBtn:       { label: 'Focus button' },
  };

  const THEMES = [
    { key: 'system', icon: 'theme-system', label: 'System' },
    { key: 'light',  icon: 'theme-light', label: 'Light' },
    { key: 'dark',   icon: 'theme-dark', label: 'Dark' },
  ];
  // Palette (axe orthogonal au clair/sombre). 'default' = le monde café ; 'indigo' = l'ancien défaut.
  const SCHEMES = [
    { key: 'default', icon: 'dot', color: '#96684f', label: 'Coffee' },
    { key: 'indigo',  icon: 'dot', color: '#7d74f5', label: 'Indigo' },
    { key: 'legacy',  icon: 'dot', color: '#a07a55', label: 'Legacy' },
    { key: 'datadog', icon: 'dot', color: '#632ca6', label: 'Datadog' },
    { key: 'gruvbox', icon: 'dot', color: '#d65d0e', label: 'Gruvbox' },
    { key: 'claude',  icon: 'dot', color: '#b14f32', label: 'Claude' },
    { key: 'hermes',  icon: 'dot', color: '#0053fd', label: 'Hermes' },
  ];
  // Forme des angles (3e axe orthogonal : se combine avec n'importe quel clair/sombre et palette).
  const INTERFACES = [
    { key: 'full', icon: 'pane', label: 'Full' },
    { key: 'minimal', icon: 'dot', label: 'Minimal' },
  ];
  const CORNERS = [
    { key: 'round', icon: 'dot', label: 'Rounded' },
    { key: 'sharp', icon: 'pane', label: 'Square' },
  ];

  // Défauts de session (modèle / effort / mode de permission) pré-sélectionnés dans les formulaires
  // Nouvelle session et Resume. '' = hériter de la config Claude Code (~/.claude). Champs locaux
  // resynchronisés depuis le store, persistés à chaque changement du sélecteur.
  let defModel = $state(settings.defaultModel || '');
  let defEffort = $state(settings.defaultEffort || '');
  let defMode = $state(settings.defaultMode || '');
  $effect(() => { defModel = settings.defaultModel || ''; defEffort = settings.defaultEffort || ''; defMode = settings.defaultMode || ''; });
  function saveDefaults() {
    updateSettings({ defaultModel: defModel, defaultEffort: defEffort, defaultMode: defMode });
  }

  // The provider whose launches take these defaults (`settingsDefaults`): its pickers.
  const defaultsProvider = $derived(providerListAll(data.providerList).find((p) => p.settingsDefaults)?.id || null);

  // Visible models: a hide list (cf. src/lib/models.js) per catalogue. Providers of one engine
  // that share a settings key (`hiddenModelsSetting`) share it; any other provider has its own
  // (`hiddenModels` of its entry). The lists come from /api/provider-options, so a model shipped
  // by an update shows up without ticking anything here.
  const catalogues = $derived.by(() => {
    const out = [];
    for (const p of providerListAll(data.providerList)) {
      if (!data.providers?.[p.id] || !p.capabilities?.models) continue;
      const key = p.hiddenModelsSetting ? 'setting:' + p.hiddenModelsSetting : 'provider:' + p.id;
      const c = out.find((x) => x.key === key);
      if (c) c.providers.push(p);
      else out.push({ key, setting: p.hiddenModelsSetting || null, providers: [p] });
    }
    // The broadest provider of a shared catalogue lists it (no `models` filter).
    return out.map((c) => ({ ...c, source: (c.providers.find((p) => !p.models?.length) || c.providers[0]).id }));
  });
  const catalogueSources = $derived(catalogues.map((c) => c.source).join(','));
  let catalogueOpts = $state({});
  $effect(() => {
    const ids = catalogueSources ? catalogueSources.split(',') : [];
    let alive = true;
    for (const id of ids) {
      getProviderOptions(id).then((o) => { if (alive) catalogueOpts = { ...catalogueOpts, [id]: o }; }).catch(() => {});
    }
    return () => { alive = false; };
  });
  const catalogueHidden = (c) => new Set((c.setting ? settings[c.setting] : c.providers[0].hiddenModels) || []);
  async function toggleModel(c, id) {
    const cur = [...catalogueHidden(c)];
    const next = cur.includes(id) ? cur.filter((m) => m !== id) : [...cur, id];
    if (c.setting) { updateSettings({ [c.setting]: next }); return; }
    const pid = c.providers[0].id;
    const raw = settings.providers?.[pid];
    const entry = typeof raw === 'string' ? { enabled: raw } : { ...(raw || {}) };
    await updateSettings({ providers: { ...(settings.providers || {}), [pid]: { ...entry, hiddenModels: next } } });
    loadProviders();
  }

  // Projet de démarrage rapide : cwd utilisé quand une session est lancée sans dossier (p.ex. un
  // raccourci macOS qui POST /api/launch avec juste un prompt). Liste = projets connus (comme la
  // Nouvelle session), + « Other folder… » via le sélecteur de dossier du navigateur. '' = aucun (cwd requis comme avant).
  const projs = $derived(knownProjects(data.sessions));
  const quickProject = $derived(settings.quickLaunchProject || '');
  let picking = $state(false);
  async function browseQuickProject() {
    if (picking) return;
    picking = true;
    try {
      const r = await pickFolder(quickProject || undefined);
      if (r.ok && r.data?.dir) updateSettings({ quickLaunchProject: r.data.dir });
    } finally {
      picking = false;
    }
  }

  // ⋯ menu controls: read / toggle one entry.
  const sbOn = (k) => settings.statusBar?.[k] !== false;
  function toggleStatusBar(key) {
    updateSettings({ statusBar: { ...settings.statusBar, [key]: !sbOn(key) } });
  }
  // Resync live states: recomputes every session's state now instead of waiting for the poll.
  let resyncing = $state(false);
  let resyncStatus = $state('');
  async function doResync() {
    if (resyncing) return;
    resyncing = true; resyncStatus = '';
    const res = await resync().catch((e) => ({ ok: false, data: { error: e.message } }));
    if (res.ok) {
      await loadSessions(); ui.tick++;         // push the refreshed states into the UI
      resyncStatus = `✓ resynced ${res.data.count} sessions`;
    } else {
      resyncStatus = '✗ ' + (res.data?.error || 'failed');
    }
    resyncing = false;
    setTimeout(() => { resyncStatus = ''; }, 3000);
  }

  // ── Claude Code version (installed binary + outdated live sessions) ───────────────────────────
  // A session keeps running the version it started with: upgrading the binary doesn't touch live
  // sessions until they're restarted (kill + `claude --resume`). We surface which live sessions run
  // an older version than installed, let the user upgrade the binary (never sudo), and reconnect.
  let claude = $state(null);           // { install, installed, outdated } | { error }
  let claudeLoading = $state(false);
  let claudeStatus = $state('');
  let upgrading = $state(false);
  let restartingId = $state('');       // session id currently restarting (single-flight)
  let bulkBusy = $state(false);        // "Upgrade & reconnect all" in flight
  const restarted = $state(new Set()); // ids restarted this visit → filtered out (transcript version lags until it next writes)

  const outdatedRows = $derived((claude?.outdated || []).filter((r) => !restarted.has(r.id)));

  async function loadClaude() {
    claudeLoading = true;
    try {
      claude = await getClaudeVersion();
    } catch (e) {
      claude = { error: e.message || 'failed to load claude version' };
    }
    claudeLoading = false;
  }

  async function doUpgrade() {
    if (upgrading || !claude?.install) return;
    upgrading = true; claudeStatus = '⏳ upgrading…';
    const res = await upgradeClaude().catch((e) => ({ ok: false, data: { error: e.message } }));
    upgrading = false;
    if (res.ok) {
      claudeStatus = `✓ upgraded to ${res.data.installed}`;
      await loadClaude();
    } else if (res.data?.needsSudo) {
      claudeStatus = '✗ ' + (res.data.warning || 'upgrade needs elevated permissions');
    } else {
      claudeStatus = '✗ ' + (res.data?.warning || res.data?.error || 'upgrade failed');
    }
    setTimeout(() => { claudeStatus = ''; }, 6000);
  }

  // Restart one session so it picks up the installed version. A session that's actively working is
  // guarded behind a confirm (kill + resume loses in-memory state; the transcript is reloaded).
  async function doRestart(row) {
    if (restartingId || bulkBusy) return false;
    if (row.state === 'working' && !confirm(`“${row.projectName || row.id}” is working right now.\nRestart it? In-memory state is lost; the session resumes from its transcript.`)) return false;
    restartingId = row.id; claudeStatus = '';
    const res = await restartClaudeSession(row.id).catch((e) => ({ ok: false, data: { error: e.message } }));
    restartingId = '';
    if (res.ok) { restarted.add(row.id); claude = { ...claude }; return true; }
    claudeStatus = '✗ ' + (res.data?.error || 'restart failed');
    setTimeout(() => { claudeStatus = ''; }, 5000);
    return false;
  }

  // Upgrade the binary first (if possible), then reconnect every still-outdated session in sequence.
  async function doUpgradeAndReconnect() {
    if (bulkBusy || restartingId) return;
    bulkBusy = true;
    try {
      if (claude?.install?.upgrade && !claude.install.needsSudo) {
        claudeStatus = '⏳ upgrading…';
        const up = await upgradeClaude().catch((e) => ({ ok: false, data: { error: e.message } }));
        if (up.ok) { await loadClaude(); }
        else { claudeStatus = '✗ ' + (up.data?.warning || up.data?.error || 'upgrade failed'); bulkBusy = false; setTimeout(() => { claudeStatus = ''; }, 6000); return; }
      }
      const rows = [...(claude?.outdated || [])].filter((r) => !restarted.has(r.id));
      let done = 0;
      for (const r of rows) {
        claudeStatus = `⏳ reconnecting ${done + 1}/${rows.length}…`;
        const res = await restartClaudeSession(r.id).catch(() => ({ ok: false }));
        if (res.ok) { restarted.add(r.id); done++; }
      }
      claude = { ...claude };
      claudeStatus = `✓ reconnected ${done} session${done === 1 ? '' : 's'}`;
    } finally {
      bulkBusy = false;
      setTimeout(() => { claudeStatus = ''; }, 6000);
    }
  }

  // ── Git branch of the running hooked instance ─────────────────────────────────────────────────
  // Operates on the repo the server itself lives in (resolved server-side at runtime).
  let git = $state(null);          // { current, dirty, ahead, behind, upstream, branches, sync } | { error }
  let gitLoading = $state(false);
  let selected = $state('');       // branch chosen in the picker
  let checkoutStatus = $state(''); // feedback line
  let showOverrides = $state(false); // dirty deny → offer stash / force
  let checkingOut = $state(false);

  async function loadGit() {
    gitLoading = true;
    try {
      const d = await getGit();
      git = d;
      if (d && !d.error && !selected) selected = d.current || '';
    } catch (e) {
      git = { error: e.message || 'failed to load git status' };
    }
    gitLoading = false;
  }
  onMount(() => { loadGit(); loadClaude(); });

  // ─── Access (server/auth.js) ─────────────────────────────────────────────────────────────
  // Mode switch, password, device tokens. The server refuses a switch that would lock you out
  // ('login' without a password, 'tokens' without a token); the controls mirror that rule.
  let authInfo = $state(null);   // GET /api/auth/session
  let authTokens = $state([]);
  let authMsg = $state('');
  let pwCurrent = $state('');
  let pwNew = $state('');
  let pwBusy = $state(false);
  let tokName = $state('');
  let tokDrive = $state(false);
  let tokFresh = $state(null);   // { name, token } — the clear token, shown once
  let pairCodes = $state([]);    // pending pairing codes (never the code itself)
  let pairName = $state('');
  let pairDrive = $state(true);
  let pairFresh = $state(null);  // { name, code, link, expiresAt } — shown once
  const authMode = $derived(settings.auth || 'off');
  async function loadAuth() {
    try { authInfo = await getAuthSession(); } catch (_) { authInfo = null; }
    if (authInfo?.canManage) {
      try { authTokens = (await getAuthTokens()).tokens || []; } catch (_) { authTokens = []; }
      try { pairCodes = (await getPairCodes()).codes || []; } catch (_) { pairCodes = []; }
    }
  }
  $effect(() => { if (accessOn) loadAuth(); });
  async function setAuthMode(mode) {
    if (mode === authMode) return;
    if (mode === 'tokens' && !confirm('In tokens mode the API only accepts device tokens: this browser loses access to the dashboard. Switch back by editing auth in ~/.claude/hooked/settings.json, or through the API with a drive token. Continue?')) return;
    const res = await updateSettings({ auth: mode });
    authMsg = res.ok ? '' : '✗ ' + (res.data?.error || 'failed');
    if (res.ok && mode === 'tokens') location.reload();
  }
  async function savePassword() {
    pwBusy = true;
    const res = await setAuthPassword(pwNew, pwCurrent || undefined);
    pwBusy = false;
    authMsg = res.ok ? '✓ password saved' + (authInfo?.hasPassword ? ' — other browsers are signed out' : '') : '✗ ' + (res.data?.error || 'failed');
    if (res.ok) { pwNew = ''; pwCurrent = ''; loadAuth(); }
  }
  async function addToken() {
    const res = await createAuthToken(tokName, tokDrive ? ['read', 'drive'] : ['read']);
    if (!res.ok) { authMsg = '✗ ' + (res.data?.error || 'failed'); return; }
    tokFresh = { name: res.data.name, token: res.data.token };
    tokName = ''; tokDrive = false; authMsg = '';
    loadAuth();
  }
  async function dropToken(t) {
    if (!confirm(`Revoke the token “${t.name}”? Whatever uses it loses access at once.`)) return;
    const res = await revokeAuthToken(t.id);
    authMsg = res.ok ? '' : '✗ ' + (res.data?.error || 'failed');
    loadAuth();
  }
  async function addPairCode() {
    const res = await createPairCode(pairName, pairDrive ? ['read', 'drive'] : ['read']);
    if (!res.ok) { authMsg = '✗ ' + (res.data?.error || 'failed'); return; }
    pairFresh = { name: res.data.name, code: res.data.code, link: res.data.link, expiresAt: res.data.expiresAt };
    pairName = ''; authMsg = '';
    loadAuth();
  }
  async function dropPairCode(c) {
    const res = await cancelPairCode(c.id);
    authMsg = res.ok ? '' : '✗ ' + (res.data?.error || 'failed');
    if (pairFresh && res.ok) pairFresh = null;
    loadAuth();
  }
  async function signOut() {
    await logout();
    location.href = '/login';
  }
  const fmtDate = (ms) => (ms ? new Date(ms).toLocaleString() : 'never');
  let userTheme = $state(null);
  onMount(() => { getUserTheme().then((t) => (userTheme = t)).catch(() => {}); });

  // ── Keyboard shortcuts ─────────────────────────────────────────────────────────────────────
  let shortcuts = $state(getAllBindings());
  let recordingId = $state(null);
  function startRecording(id) { recordingId = id; }
  function cancelRecording() { recordingId = null; }
  function doResetBinding(id) {
    resetBinding(id);
    shortcuts = getAllBindings();
  }
  function doResetAll() {
    resetAllShortcuts();
    shortcuts = getAllBindings();
  }

  async function doCheckout(strategy) {
    if (!selected || checkingOut) return;
    checkingOut = true; checkoutStatus = strategy === 'block' ? '' : '';
    const res = await checkoutBranch(selected, strategy).catch((e) => ({ ok: false, data: { error: e.message } }));
    checkingOut = false;
    if (res.ok) {
      showOverrides = false;
      checkoutStatus = `✓ on ${res.data.status?.current ?? selected}` + (res.data.stashRef ? ` (stashed: ${res.data.stashRef})` : '');
      await loadGit();
      setTimeout(() => { checkoutStatus = ''; }, 4000);
    } else if (res.data?.dirty) {
      showOverrides = true;
      checkoutStatus = '✗ working tree is dirty — choose how to proceed';
    } else {
      showOverrides = false;
      checkoutStatus = '✗ ' + (res.data?.error || 'checkout failed');
      setTimeout(() => { checkoutStatus = ''; }, 5000);
    }
  }

  async function dismissRestart() {
    const res = await dismissRestartNotice().catch(() => null);
    if (res?.ok && git) git = { ...git, sync: res.data.sync };
  }
</script>

<svelte:window onkeydown={(e) => {
  if (!recordingId) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.key === 'Escape') { recordingId = null; return; }
  const keys = keysFromEvent(e);
  if (!keys) return;
  setBinding(recordingId, keys);
  recordingId = null;
  shortcuts = getAllBindings();
}} />

<section id="view-settings" class="view active">
  <div class="set-wrap">
    <nav class="set-nav" bind:this={navEl} aria-label="Settings sections">
      {#each navVisible.filter((n) => !matchSecs || matchSecs.has(n.id)) as n (n.id)}
        <a href="#{n.id}" class:active={activeSec === n.id} onclick={(e) => { e.preventDefault(); goTo(n.id); }}>{n.label}</a>
      {/each}
    </nav>

    <div class="settings">
    <h1>Settings</h1>
    <p class="lead">Persisted server-side (shared across browsers). More will be added as needed.</p>

    <div class="set-search">
      <div class="set-search-box">
        <span class="set-search-icon"><Icon name="search" size={15} /></span>
        <input type="search" placeholder="Search settings…" aria-label="Search settings"
               autocomplete="off" spellcheck="false" bind:value={query}
               onkeydown={(e) => { if (e.key !== 'Escape') return; e.stopPropagation(); if (query) query = ''; else e.currentTarget.blur(); }} />
        {#if query}
          <button class="set-search-clear" onclick={() => (query = '')} title="Clear search" aria-label="Clear search"><Icon name="close" size={13} /></button>
        {/if}
      </div>
    </div>

    <div class="cards" bind:this={cardsEl}>
    <div class="card" id="pset-appearance" data-sec>
      <h2>Theme</h2>
      <p class="hint">Interface appearance. (Per-browser preference.)</p>
      <div class="chips">
        {#each THEMES as t (t.key)}
          <button class="chip" class:active={ui.theme === t.key} onclick={() => setTheme(t.key)}>
            <Icon name={t.icon} size={14} /> {t.label}
          </button>
        {/each}
      </div>

      <h2 style="margin-top:var(--space-22)">Interface</h2>
      <p class="hint"><strong>Minimal</strong> keeps the conversation, the session list and the main actions, and hides the rest: usage gauges, keyboard hints, tags, the fleet wheel, thinking blocks, the terminal strip, shadows and textures. Hidden controls stay in the command palette, the ⋯ menus and Settings. Combines with any theme and palette. (Per-browser preference.)</p>
      <div class="chips">
        {#each INTERFACES as v (v.key)}
          <button class="chip" class:active={ui.iface === v.key} onclick={() => setInterface(v.key)}>
            <Icon name={v.icon} size={14} /> {v.label}
          </button>
        {/each}
      </div>

      <h2 style="margin-top:var(--space-22)">Corners</h2>
      <p class="hint"><strong>Square</strong> removes every rounded corner — cards, buttons, chips, status dots, the lot. Combines with any theme and palette. (Per-browser preference.)</p>
      <div class="chips">
        {#each CORNERS as c (c.key)}
          <button class="chip" class:active={ui.corners === c.key} onclick={() => setCorners(c.key)}>
            <Icon name={c.icon} size={14} /> {c.label}
          </button>
        {/each}
      </div>

      <h2 style="margin-top:var(--space-22)">Color scheme</h2>
      <p class="hint">Palette used for both light and dark. <strong>Coffee</strong> is the default: raw green-coffee surfaces, espresso ink, one flavour-wheel colour per session state. <strong>Indigo</strong> is the previous default. <strong>Legacy</strong> restores the previous warm cream / terracotta look; <strong>Datadog</strong> is a cool purple, tighter corners and flatter surfaces, closer to a monitoring console; <strong>Gruvbox</strong> is the retro warm palette of the editor theme of the same name; <strong>Hermes</strong> follows Hermes Desktop: GitHub neutrals, Nous blue, near-square corners, an unboxed conversation. (Per-browser preference.)</p>
      <div class="chips">
        {#each SCHEMES as s (s.key)}
          <button class="chip" class:active={ui.scheme === s.key} onclick={() => setScheme(s.key)}>
            <Icon name={s.icon} color={s.color} size={14} /> {s.label}
          </button>
        {/each}
      </div>

      <h2 style="margin-top:var(--space-22)">Custom CSS</h2>
      <p class="hint"><code>{userTheme?.file || 'theme.css'}</code>{userTheme && !userTheme.exists ? ' (not created yet)' : ''} loads after hooked's styles and applies as soon as you save it. Override any token there, including <code>--density</code>, <code>--roundness</code> and <code>--radius-max</code>. Add <code>!important</code> to win over every palette and dark mode. (Shared setting.)</p>
    </div>

    <div class="card">
      <h2>Companion</h2>
      <p class="hint">A little pixel buddy dancing above the interface. Drag it anywhere — it stays where you drop it. (Per-browser preference.)</p>
      <label class="check">
        <input type="checkbox" checked={ui.companion} onchange={(e) => (ui.companion = e.currentTarget.checked)} />
        <span>Show the companion</span>
      </label>
    </div>

    <div class="card" id="pset-sidebar" data-sec>
      <h2>Navigation</h2>
      <p class="hint">Which spaces show as tabs next to the Deck in the top bar. Hidden ones move to the More menu and stay reachable from the omnibar (⌘P). (Shared setting.)</p>
      <div class="navtabs-edit">
        {#each navTabsWith(extensionTabs()).filter((t) => pageAvailable(t.key, extensions.list)) as t (t.key)}
          {@const on = (settings.navTabs || []).includes(t.key)}
          <label class="check">
            <input type="checkbox" checked={on}
                   onchange={() => updateSettings({ navTabs: on ? settings.navTabs.filter((k) => k !== t.key) : [...(settings.navTabs || []), t.key] })} />
            <span><Icon name={t.icon} size={14} /> {t.label}</span>
          </label>
        {/each}
      </div>
      <h2 style="margin-top:var(--space-16)">Default page</h2>
      <p class="hint">Which space opens when you first load hooked (also where the logo goes).</p>
      <label class="filter" style="margin-bottom:var(--space-16)">
        <select value={settings.defaultPage} onchange={(e) => updateSettings({ defaultPage: e.currentTarget.value })}>
          <option value="deck">Deck (triage)</option>
          {#each navTabsWith(extensionTabs()).filter((t) => pageAvailable(t.key, extensions.list)) as t (t.key)}<option value={t.key}>{t.label}</option>{/each}
        </select>
      </label>
      <h2 style="margin-top:var(--space-6)">Prompt cache countdown</h2>
      <p class="hint">Time left before a session's prompt cache expires, on its sidebar row. Replying before then re-reads the conversation at the cached rate.</p>
      <div style="display:flex; gap:var(--space-10); flex-wrap:wrap">
        <label class="filter">
          <select value={settings.sidebarCache.display} onchange={(e) => saveSidebarCache({ display: e.currentTarget.value })}>
            <option value="badge">Badge beside the elapsed time</option>
            <option value="replace">In place of the elapsed time</option>
          </select>
        </label>
        <label class="filter">
          <select value={settings.sidebarCache.windowMin} onchange={(e) => saveSidebarCache({ windowMin: parseInt(e.currentTarget.value, 10) })}>
            <option value={5}>Last 5 min</option>
            <option value={15}>Last 15 min</option>
            <option value={30}>Last 30 min</option>
            <option value={0}>Always</option>
          </select>
        </label>
      </div>
    </div>

    <div class="card" id="pset-editor" data-sec>
      <h2>Code editor</h2>
      <p class="hint">Editor used by the <strong>editor</strong> links in the Ship / Files lenses (open one file) and by <strong>Open in …</strong> (open the whole project folder). Opening a file goes through the editor's URL scheme — the editor must be installed and, on first use, the browser will ask to allow it. Opening a folder runs the editor's CLI on the server, so that command must be in <code>PATH</code> (<code>{EDITORS.find((e) => e.key === (settings.editor || 'vscode'))?.cli}</code> for the current choice). (Shared setting.)</p>
      <div class="chips">
        {#each EDITORS as ed (ed.key)}
          <button class="chip" class:active={(settings.editor || 'vscode') === ed.key} onclick={() => updateSettings({ editor: ed.key })}>
            <Icon name={ed.icon} size={14} /> {ed.label}
          </button>
        {/each}
      </div>
    </div>

    <div class="card" id="pset-speech" data-sec>
      <h2>Voice dictation</h2>
      <p class="hint">Locale used by the composer's microphone (speech to text, Web Speech API). The mic button only shows up on a browser that supports recognition. (Shared setting.)</p>
      <label class="check">
        <input type="checkbox" checked={settings.speechEnabled !== false}
               onchange={(e) => updateSettings({ speechEnabled: e.currentTarget.checked })} />
        <span>Show the mic button in the composer</span>
      </label>
      <div class="cmd-row">
        <select class="cmd-input" disabled={settings.speechEnabled === false} value={settings.speechLang} onchange={(e) => updateSettings({ speechLang: e.currentTarget.value })}>
          {#each SPEECH_LOCALES as l (l.key)}
            <option value={l.key}>{l.label} — {l.key}</option>
          {/each}
        </select>
      </div>
    </div>

    <div class="card" id="pset-new" data-sec>
      <h2>New session defaults</h2>
      <p class="hint">Model, reasoning effort and permission mode pre-selected when you start a new session or resume one. <strong>Inherit</strong> falls back to your Claude Code config (<code>~/.claude</code>).</p>
      <ModelEffort showMode allowInherit provider={defaultsProvider} bind:model={defModel} bind:effort={defEffort} bind:mode={defMode} onchange={saveDefaults} />
    </div>

    <div class="card" id="pset-models" data-sec>
      <h2>Visible models</h2>
      <p class="hint">Which models appear in the model selectors (new session, resume, and the live switch in a session header). Each provider's list comes from the installed binary — this only <strong>hides</strong> entries, so a model shipped by a future update shows up on its own. Hiding is cosmetic: a hidden model stays valid, and a session already running on one keeps showing it. Family defaults (<em>Opus</em>, <em>Sonnet</em>…) are never hidden. (Shared setting.)</p>
      {#each catalogues as c (c.key)}
        {@const o = catalogueOpts[c.source]}
        {@const off = catalogueHidden(c)}
        {@const locked = new Set((o?.models || []).filter((m) => m.hideable === false).map((m) => m.alias || m.name))}
        <h3 class="mf-sec">{c.providers.map((p) => p.label).join(' · ')}</h3>
        {#if !o}
          <p class="hint">Loading…</p>
        {:else if !(o.models || []).length}
          <p class="hint">No model list available{o.error ? `: ${o.error}` : '.'}</p>
        {:else if o.modelGroups?.length}
          {#each o.modelGroups as g (g.label)}
            <div class="mf-row">
              <span class="mf-fam">{g.label}</span>
              <div class="chips">
                {#each g.opts as [id, label] (id)}
                  {#if locked.has(id)}
                    <span class="chip mf-locked" title="Family default — always shown">{label}</span>
                  {:else}
                    <button class="chip" class:active={!off.has(id)} onclick={() => toggleModel(c, id)}
                            title={off.has(id) ? `${id} — hidden, click to show` : `${id} — shown, click to hide`}>
                      <Icon name={off.has(id) ? 'eye-off' : 'eye'} size={13} /> {label}
                    </button>
                  {/if}
                {/each}
              </div>
            </div>
          {/each}
        {:else}
          {#if c.setting && c.providers.length > 1}<p class="hint">Shared by these providers. A provider can also hide models of its own (<code>hiddenModels</code>).</p>{/if}
          <div class="chips mf-flat">
            {#each o.models as m (m.alias || m.name)}
              {@const id = m.alias || m.name}
              {#if locked.has(id)}
                <span class="chip mf-locked" title="Always shown">{m.label || id}</span>
              {:else}
                <button class="chip" class:active={!off.has(id)} onclick={() => toggleModel(c, id)}
                        title={off.has(id) ? `${id} — hidden, click to show` : `${id} — shown, click to hide`}>
                  <Icon name={off.has(id) ? 'eye-off' : 'eye'} size={13} /> {m.label || id}
                </button>
              {/if}
            {/each}
          </div>
        {/if}
      {/each}
    </div>

    <div class="card" id="pset-prompt" data-sec>
      <h2>System prompt</h2>
      <p class="hint">Instructions added after the agent's own system prompt, in every new session (Claude and pi): your conventions, the language to answer in, what to never do… They apply to sessions launched from now on; a Claude session keeps the prompt it started with.</p>
      <textarea class="cmd-input sp-input" rows="6" spellcheck="false" placeholder="e.g. Answer in French. Commit messages in English, signed. Never push to main."
                value={settings.systemPromptAppend || ''} onchange={(e) => updateSettings({ systemPromptAppend: e.currentTarget.value })}></textarea>
    </div>

    <div class="card" id="pset-project" data-sec>
      <h2>Default folder</h2>
      <p class="hint">Where a session runs when it is launched <strong>without</strong> a folder: “Default folder” in New session, a macOS shortcut or an agent's <code>start_session</code> with only a prompt. Left empty, it is <code>~/hooked-workspace</code> (<code>/home/hooked/work</code> in the container), created on first use.</p>
      <div class="cmd-row">
        <select class="cmd-input" value={quickProject} onchange={(e) => updateSettings({ quickLaunchProject: e.currentTarget.value })}>
          <option value="">Built-in default</option>
          {#each projs as [cwd, name] (cwd)}
            <option value={cwd}>{name} — {cwd}</option>
          {/each}
          {#if quickProject && !projs.some(([c]) => c === quickProject)}
            <option value={quickProject}>{quickProject}</option>
          {/if}
        </select>
        <button class="save" onclick={browseQuickProject} disabled={picking}>{#if picking}<Icon name="queued" size={14} />{:else}<Icon name="folder-open" size={14} />{/if} Browse…</button>
      </div>
      <h2 style="margin-top:var(--space-18)">Providers</h2>
      <p class="hint">The agents hooked can drive. Built-ins: <strong>Claude</strong> (Claude Code through the Agent SDK) and <strong>Pi</strong> (the pi coding agent, any model it is signed in to). Add your own on an engine: <code>pi</code> narrowed to some models (<code>mistral/*</code>…), <code>acp</code> for any Agent Client Protocol agent (Gemini CLI, Codex, OpenCode, Goose…), or an external engine module. <strong>Auto</strong> = detect the agent; <strong>On</strong> = forced active (e.g. frozen PATH under launchd); <strong>Off</strong> = hidden and not launchable. Details in <code>docs/providers.md</code>.</p>
      <ProvidersSettings />
    </div>

    {#each extSections as e (e.id)}
      <div class="card ext-card" id="pset-{e.id}" data-sec><ExtensionSection ext={e} /></div>
    {/each}

    {#if claudeAccount}
    <div class="card" id="pset-autocompact" data-sec>
      <h2>Auto-compact</h2>
      <p class="hint">Anthropic caches a session's conversation for <strong>1 hour</strong> after each request. Past that, the next message re-writes all of it at the cache-write rate (2× input) — whether the session stayed open or is resumed. On a subscription, one cold prompt on a large session has been measured at ~20 % of a 5-hour window.</p>
      <label class="check">
        <input type="checkbox" checked={!!ac.enabled}
               onchange={(e) => saveAutoCompact({ enabled: e.currentTarget.checked })} />
        <span>Compact sessions left waiting for me, just before their cache expires</span>
      </label>
      <p class="hint" style="margin:var(--space-10) 0 0">hooked runs <code>/compact</code> about {AC_LEAD_MIN} min before expiry on a driven session waiting for your reply — never while it works or while a question is pending, never once the cache is already cold. The conversation is re-read at the cached rate (≈ {AC_READ_PCT} % of a cold re-write) and replaced by a summary: coming back two hours or a day later re-caches the summary, not the thread, and every later turn is lighter too.</p>
      <div class="cmd-row" style="margin-top:var(--space-10)">
        <label class="dg-field">Only above
          <select class="dg-sel" value={String(ac.minContextK ?? 100)} disabled={!ac.enabled}
                  onchange={(e) => saveAutoCompact({ minContextK: parseInt(e.currentTarget.value, 10) })}>
            {#each [0, 50, 100, 200, 400] as k}<option value={String(k)}>{k === 0 ? 'any size' : k + 'k tokens'}</option>{/each}
          </select>
          of context
        </label>
      </div>
      <p class="hint" style="margin:var(--space-8) 0 0"><strong>It is lossy</strong>: exact outputs, file contents and reasoning of earlier turns give way to a summary, and Claude may re-read files to pick the thread back up. Worth it if you often leave sessions for more than an hour; skip it if you usually come back within the hour — the cache is still warm then. Below the size threshold a cold resume is cheap anyway, so nothing is compacted.</p>
    </div>

    <div class="card" id="pset-live" data-sec>
      <h2>Live state</h2>
      <p class="hint">Recomputes every session's live state now to fix a stale status — e.g. a session stuck on “working” after it finished.</p>
      <div class="cmd-row">
        <button class="save" onclick={doResync} disabled={resyncing}>{#if resyncing}<Icon name="queued" size={14} /> Resyncing…{:else}<Icon name="refresh" size={14} /> Resync live states{/if}</button>
        {#if resyncStatus}<span class="status">{resyncStatus}</span>{/if}
      </div>
    </div>

    {/if}
    {#if claudeAccount}
    <div class="card" id="pset-claude" data-sec>
      <h2>Claude Code</h2>
      <div class="cmd-row" style="margin-bottom:var(--space-12)">
        <button class="save" onclick={() => openModal('llmTools')}><Icon name="tool" size={14} /> Show tools sent to the model</button>
        <span class="hint" style="margin:0">Built-in and MCP tools a driven session sends with each request, with their token cost.</span>
      </div>
      <p class="hint">A running session keeps the claude version it started with. Upgrading the binary doesn't touch live sessions until they restart — reconnecting resumes them from their transcript on the new version. In-memory state is lost by design.</p>

      {#if claudeLoading && !claude}
        <p class="hint">Loading…</p>
      {:else if claude?.error}
        <p class="hint"><Icon name="close" size={13} /> {claude.error}</p>
      {:else if claude}
        <p class="hint" style="margin-bottom:var(--space-12)">
          {#if claude.install?.method === 'absent'}
            <strong>claude not found on PATH</strong>
          {:else}
            Installed: <strong>{claude.installed || '(unknown)'}</strong>
            <span class="badge">{claude.install?.label || claude.install?.method || 'unknown'}</span>
            {#if claude.install?.real}<span class="path" title={claude.install.real}>{claude.install.real}</span>{/if}
          {/if}
        </p>

        {#if claude.install?.method !== 'absent'}
          {#if claude.install?.needsSudo}
            <div class="restart-notice">
              <span><Icon name="lock" size={14} /> Upgrade needs elevated permissions (install prefix not writable). Run <code>{claude.install.upgrade}</code> in a terminal.</span>
            </div>
          {:else if claude.install?.upgrade}
            <div class="cmd-row" style="margin-bottom:var(--space-12)">
              <button class="save" onclick={doUpgrade} disabled={upgrading || bulkBusy}>{#if upgrading}<Icon name="queued" size={14} /> Upgrading…{:else}<Icon name="arrow-up" size={14} /> Upgrade claude{/if}</button>
              <span class="hint" style="margin:0"><code>{claude.install.upgrade}</code></span>
            </div>
          {:else}
            <p class="hint" style="margin-bottom:var(--space-12)">Unknown install method — upgrade claude manually.</p>
          {/if}
        {/if}

        {#if outdatedRows.length}
          <div class="cmd-row" style="margin-bottom:var(--space-10)">
            <strong style="font-size: var(--t-ui)">{outdatedRows.length} live session{outdatedRows.length === 1 ? '' : 's'} running an older version</strong>
            <button class="save" onclick={doUpgradeAndReconnect} disabled={bulkBusy || !!restartingId || upgrading}>{#if bulkBusy}<Icon name="queued" size={14} /> Working…{:else}<Icon name="arrow-up" size={14} /> Upgrade & reconnect all{/if}</button>
          </div>
          <ul class="reorder">
            {#each outdatedRows as row (row.id)}
              <li>
                <span class="ro-name">{row.projectName || row.id}</span>
                <span class="ver">{row.version} <Icon name="arrow-right" size={12} /> {row.installed}</span>
                {#if row.state === 'working'}<span class="badge dirty">working</span>{/if}
                <span class="ro-actions">
                  <button class="mini wide" disabled={!!restartingId || bulkBusy} onclick={() => doRestart(row)}>
                    {#if restartingId === row.id}<Icon name="queued" size={13} />{:else}<Icon name="refresh" size={13} /> Restart & reconnect{/if}
                  </button>
                </span>
              </li>
            {/each}
          </ul>
        {:else if claude.installed}
          <p class="hint" style="margin:0"><Icon name="check" size={13} /> All live sessions are on the installed version.</p>
        {/if}
        {#if claudeStatus}<p class="status" style="margin:var(--space-10) 0 0">{claudeStatus}</p>{/if}
      {/if}
    </div>
    {/if}

    <div class="card" id="pset-git" data-sec>
      <h2>Git branch</h2>
      <p class="hint">Branch of the running hooked instance itself (the repo the server lives in). Checkout is blocked when the working tree is dirty; overrides let you stash or force.</p>

      {#if git?.sync?.restartNeeded}
        <div class="restart-notice">
          <span><Icon name="refresh" size={14} /> {git.sync.note || 'A restart is needed to finish applying an update.'}</span>
          <button class="mini" onclick={dismissRestart}>Dismiss</button>
        </div>
      {:else if git?.sync?.note}
        <p class="hint" style="margin-bottom:var(--space-12)"><Icon name="info" size={14} /> {git.sync.note}</p>
      {/if}

      {#if gitLoading && !git}
        <p class="hint">Loading…</p>
      {:else if git?.error}
        <p class="hint"><Icon name="close" size={13} /> {git.error}</p>
      {:else if git}
        <p class="hint" style="margin-bottom:var(--space-12)">
          Current: <strong>{git.detached ? '(detached HEAD)' : git.current}</strong>
          {#if git.dirty}<span class="badge dirty">dirty</span>{/if}
          {#if git.behind}<span class="badge"><Icon name="arrow-down" size={12} />{git.behind} behind</span>{/if}
          {#if git.ahead}<span class="badge"><Icon name="arrow-up" size={12} />{git.ahead} ahead</span>{/if}
          {#if git.upstream}<span class="badge"><Icon name="arrow-right" size={12} /> {git.upstream}</span>{/if}
        </p>
        <div class="cmd-row">
          <select class="cmd-input" bind:value={selected}>
            {#each git.branches as b (b.name + (b.remote ? ':r' : ''))}
              <option value={b.name} disabled={b.locked}>
                {b.current ? '● ' : ''}{b.name}{b.remote ? ' (remote)' : ''}{b.locked ? ' — in worktree' : ''}
              </option>
            {/each}
          </select>
          <button class="save" onclick={() => doCheckout('block')} disabled={checkingOut || !selected || selected === git.current}>
            {#if checkingOut}<Icon name="queued" size={14} />{:else}Checkout{/if}
          </button>
          {#if checkoutStatus}<span class="status">{checkoutStatus}</span>{/if}
        </div>
        {#if showOverrides}
          <div class="cmd-row" style="margin-top:var(--space-10)">
            <span class="hint" style="margin:0">Working tree is dirty:</span>
            <button class="chip" onclick={() => doCheckout('stash')} disabled={checkingOut}><Icon name="package" size={14} /> Stash &amp; checkout</button>
            <button class="chip danger" onclick={() => doCheckout('force')} disabled={checkingOut}><Icon name="warning" size={14} tint={false} /> Force (discard changes)</button>
          </div>
        {/if}
      {/if}
    </div>

    <div class="card">
      <h2>Auto git sync</h2>
      <p class="hint">When enabled, periodically <code>git fetch</code> then <code>git pull --ff-only</code> — only if the working tree is clean and the branch is behind a fast-forwardable upstream. Never destructive; a dirty tree fetches only.</p>
      <label class="check">
        <input type="checkbox" checked={settings.autoGitSync} onchange={(e) => updateSettings({ autoGitSync: e.currentTarget.checked })} />
        <span>Enable background fetch + fast-forward pull</span>
      </label>
      <label class="check">
        <input type="checkbox" checked={settings.gitAutoRestartOnLock} onchange={(e) => updateSettings({ gitAutoRestartOnLock: e.currentTarget.checked })} />
        <span>Auto-restart the service when a pull changes <code>package-lock.json</code> (re-installs deps)</span>
      </label>
      <label class="check">
        <input type="checkbox" checked={settings.gitRestartNotice} onchange={(e) => updateSettings({ gitRestartNotice: e.currentTarget.checked })} />
        <span>Show a “restart needed / restarted” notice in the UI</span>
      </label>
    </div>

    <div class="card" id="pset-worktrees" data-sec>
      <h2>Worktrees</h2>
      <p class="hint">The <strong>worktree</strong> option of a new session creates a git worktree on a new branch, then launches the session in it. The branch has no upstream: push it with <code>git push -u origin HEAD</code>.</p>
      <div class="cmd-row">
        <input class="cmd-input" placeholder="~/.claude/hooked/worktrees" value={wtSet.location || ''} spellcheck="false"
               onchange={(e) => saveWorktrees({ location: e.currentTarget.value.trim() })} />
      </div>
      <p class="hint" style="margin:var(--space-6) 0 var(--space-12)">Folder new worktrees go into (absolute or <code>~/…</code>). Existing worktrees stay where they are.</p>
      <label class="check">
        <input type="checkbox" checked={wtSet.autoName !== false} onchange={(e) => saveWorktrees({ autoName: e.currentTarget.checked })} />
        <span>Name the branch from the first prompt (one Haiku call, e.g. <code>feat/dark-mode-toggle</code>). The session starts on a temporary <code>hooked/…</code> branch, renamed a few seconds later.</span>
      </label>
      <textarea class="cmd-input wt-instr" rows="2" placeholder="Extra naming instructions, e.g. “prefix with the Jira key when the prompt has one”" disabled={wtSet.autoName === false}
                value={wtSet.nameInstructions || ''} onchange={(e) => saveWorktrees({ nameInstructions: e.currentTarget.value })}></textarea>

      <div class="cmd-row" style="margin-top:var(--space-14)">
        <button class="save" onclick={scanWorktrees} disabled={wtScanning}>{#if wtScanning}<Icon name="queued" size={14} />{:else}<Icon name="search" size={14} />{/if} {wtList ? 'Rescan' : 'Scan worktrees'}</button>
        {#if wtStatus}<span class="status">{wtStatus}</span>{/if}
      </div>
      {#if wtList}
        {#if wtList.length}
          <ul class="rc-list">
            {#each wtList as w (w.path)}
              <li class="rc-row wt-row">
                <span class="rc-dot" class:on={w.live.length} title={w.live.length ? 'A running session uses it' : ''}></span>
                <span class="rc-path" title={w.path}>{wtShort(w.path)}<span class="wt-branch">{w.branch || '(detached)'}</span></span>
                <span class="rc-state">
                  {#if w.missing}<span class="badge dirty">missing</span>
                  {:else}
                    {#if w.managed}<span class="badge">hooked</span>{/if}
                    {#if w.dirtyFiles}<span class="badge dirty">{w.dirtyFiles} uncommitted</span>{/if}
                    {#if w.pr}<a class="badge" href={w.pr.url} target="_blank" rel="noopener">#{w.pr.number} {w.pr.state.toLowerCase()}</a>{/if}
                    {#if w.merged}<span class="badge">{w.unique === 0 ? 'nothing beyond ' + w.base : 'merged'}</span>
                    {:else if w.unique}<span class="badge">{w.unique} commit{w.unique > 1 ? 's' : ''} ahead</span>{/if}
                    {#if w.sessions.length}<span class="badge">{w.sessions.length} session{w.sessions.length > 1 ? 's' : ''}</span>{/if}
                  {/if}
                </span>
                <button class="rc-rm" disabled={wtBusy === w.path || w.live.length > 0} onclick={() => dropWorktree(w)}
                        title={w.live.length ? 'A running session uses it — archive it first' : 'Remove the worktree'} aria-label="Remove the worktree">{#if wtBusy === w.path}<Icon name="queued" size={13} />{:else}<Icon name="trash" size={13} />{/if}</button>
              </li>
            {/each}
          </ul>
        {:else}
          <p class="hint" style="margin-top:var(--space-8)">No linked worktree in the repositories of your sessions.</p>
        {/if}
      {/if}
    </div>

    <div class="card">
      <h2>Conversation diffs</h2>
      <p class="hint">How file edits render inline in the conversation. (Per-browser preference.)</p>
      <div class="chips">
        <button class="chip" class:active={!ui.diffSplit} onclick={() => (ui.diffSplit = false)}><Icon name="menu" size={14} /> Unified</button>
        <button class="chip" class:active={ui.diffSplit} onclick={() => (ui.diffSplit = true)}><Icon name="pane" size={14} /> Side-by-side</button>
      </div>
    </div>

    <div class="card" id="pset-tags" data-sec>
      <h2>Tags</h2>
      <p class="hint">Tags live only through the sessions that carry them — deleting one removes it from every session and clears it from any active filter. This can't be undone.</p>
      {#if allTags().length}
        <ul class="taglist">
          {#each allTags() as t (t)}
            {@const n = tagUsage(t)}
            <li>
              <span class="pt-pill" style="--c:{tagColor(t)}"># {t}</span>
              <span class="tl-count">{n} session{n === 1 ? '' : 's'}</span>
              <span class="tl-actions">
                {#if confirmTag === t}
                  <button class="mini danger" onclick={() => removeTag(t)} title="Confirm deletion">Confirm</button>
                  <button class="mini" onclick={() => (confirmTag = null)} title="Cancel">Cancel</button>
                {:else}
                  <button class="mini" onclick={() => removeTag(t)} title="Delete tag" aria-label="Delete tag"><Icon name="trash" size={14} /></button>
                {/if}
              </span>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="hint tl-empty">No tags yet. Add tags to a session from its ⋯ menu in the sidebar.</p>
      {/if}
    </div>

    <div class="card" id="pset-shortcuts" data-sec>
      <h2>Keyboard shortcuts</h2>
      <p class="hint">Click a shortcut to record a new binding. All shortcuts are stored per-browser.</p>
      {#each ['Navigation', 'Actions', 'Review'] as section}
        <h3 class="sc-section">{section}</h3>
        <ul class="reorder">
          {#each shortcuts.filter(s => s.section === section) as sc (sc.id)}
            <li>
              <span class="ro-name">{sc.label}</span>
              <span class="ro-actions sc-actions">
                {#if recordingId === sc.id}
                  <kbd class="sc-recording">Press a key combo…</kbd>
                  <button class="mini" onclick={cancelRecording} title="Cancel" aria-label="Cancel"><Icon name="close" size={13} /></button>
                {:else}
                  <button class="sc-key" onclick={() => startRecording(sc.id)} title="Click to remap">
                    {formatKeys(sc.keys)}
                  </button>
                  {#if sc.isCustom}
                    <button class="mini" onclick={() => doResetBinding(sc.id)} title="Reset to default" aria-label="Reset to default"><Icon name="refresh" size={13} /></button>
                  {/if}
                {/if}
              </span>
            </li>
          {/each}
        </ul>
      {/each}
      <div class="cmd-row" style="margin-top:var(--space-14)">
        <button class="chip" onclick={doResetAll}>Reset all to defaults</button>
      </div>
    </div>

    {#if accessOn}
    <div class="card" id="pset-access" data-sec>
      <h2>Access</h2>
      <p class="hint">Who may use this hooked. <strong>Off</strong>: anyone who can reach the port (fine on <code>127.0.0.1</code>, risky with <code>HOST=0.0.0.0</code>). <strong>Login</strong>: the browser asks for a password; apps and scripts use device tokens. <strong>Tokens</strong>: the API only takes device tokens, for headless use (no browser access). Shared with every client: the desktop and mobile apps need a token once auth is on.</p>
      <div class="chips" role="radiogroup" aria-label="Authentication">
        {#each [['off', 'Off'], ['login', 'Login'], ['tokens', 'Tokens']] as [m, label] (m)}
          {@const blocked = (m === 'login' && !authInfo?.hasPassword) || (m === 'tokens' && !authTokens.length)}
          <button class="chip" class:active={authMode === m} role="radio" aria-checked={authMode === m} disabled={authMode !== m && blocked}
                  title={blocked && authMode !== m ? (m === 'login' ? 'Set a password first' : 'Create a device token first') : ''}
                  onclick={() => setAuthMode(m)}>{label}</button>
        {/each}
      </div>
      {#if authInfo?.principal?.kind === 'user'}
        <div class="cmd-row" style="margin-top:var(--space-10)">
          <span class="status">Signed in in this browser.</span>
          <button class="chip" onclick={signOut}>Sign out</button>
        </div>
      {/if}

      <h3 class="sc-section" style="margin-top:var(--space-16)">Password</h3>
      <p class="hint">{authInfo?.hasPassword ? 'A password is set. Changing it signs every other browser out.' : 'No password yet: set one before switching to Login.'}</p>
      <div class="cmd-row">
        {#if authInfo?.hasPassword && authInfo?.principal?.kind !== 'user'}
          <input class="cmd-input" type="password" autocomplete="current-password" placeholder="Current password" bind:value={pwCurrent} />
        {/if}
        <input class="cmd-input" type="password" autocomplete="new-password" placeholder="New password (8+ characters)" bind:value={pwNew} />
        <button class="save" onclick={savePassword} disabled={pwBusy || pwNew.length < 8}>{authInfo?.hasPassword ? 'Change' : 'Set password'}</button>
      </div>

      <h3 class="sc-section" style="margin-top:var(--space-16)">Device tokens</h3>
      {#if authInfo?.canManage}
        <p class="hint">Bearer tokens for apps, scripts and other machines (<code>Authorization: Bearer …</code>). <strong>Read</strong> tokens only look; <strong>drive</strong> tokens can also launch and drive sessions. A token is shown once, when created.</p>
        <div class="cmd-row">
          <input class="cmd-input" placeholder="Name, e.g. phone" bind:value={tokName} maxlength="80" />
          <label class="check" style="margin:0"><input type="checkbox" bind:checked={tokDrive} /> <span>Can drive sessions</span></label>
          <button class="save" onclick={addToken}>Create token</button>
        </div>
        {#if tokFresh}
          <div class="restart-notice" style="margin-top:var(--space-10)">
            <span>Token “{tokFresh.name}”: <code class="tok">{tokFresh.token}</code> — copy it now, it will not be shown again.</span>
            <button class="chip" onclick={() => { navigator.clipboard?.writeText(tokFresh.token); }}>Copy</button>
            <button class="chip" onclick={() => (tokFresh = null)}>Done</button>
          </div>
        {/if}
        {#if authTokens.length}
          <ul class="rc-list">
            {#each authTokens as t (t.id)}
              <li class="rc-row">
                <span class="rc-path"><strong>{t.name}</strong> · {t.scopes.join(', ')}</span>
                <span class="rc-state">created {fmtDate(t.createdAt)} · last used {fmtDate(t.lastUsedAt)}</span>
                <button class="rc-rm" onclick={() => dropToken(t)} title="Revoke" aria-label="Revoke token {t.name}"><Icon name="close" size={13} /></button>
              </li>
            {/each}
          </ul>
        {/if}
        <h3 class="sc-section" style="margin-top:var(--space-16)">Pair a device</h3>
        <p class="hint">A one-time code for the desktop, Android or iOS app: open the link on the device (or type the code in its connection screen) and it trades the code for its own device token. Valid 15 minutes, single use.</p>
        <div class="cmd-row">
          <input class="cmd-input" placeholder="Name, e.g. tablet (optional)" bind:value={pairName} maxlength="80" />
          <label class="check" style="margin:0"><input type="checkbox" bind:checked={pairDrive} /> <span>Can drive sessions</span></label>
          <button class="save" onclick={addPairCode}>Create code</button>
        </div>
        {#if pairFresh}
          <div class="restart-notice" style="margin-top:var(--space-10)">
            <span>Code <code class="tok">{pairFresh.code}</code>{#if pairFresh.link} · link <code class="tok">{pairFresh.link}</code>{/if} — until {fmtDate(pairFresh.expiresAt)}.</span>
            {#if pairFresh.link}<button class="chip" onclick={() => { navigator.clipboard?.writeText(pairFresh.link); }}>Copy link</button>{/if}
            <button class="chip" onclick={() => (pairFresh = null)}>Done</button>
          </div>
        {/if}
        {#if pairCodes.length}
          <ul class="rc-list">
            {#each pairCodes as c (c.id)}
              <li class="rc-row">
                <span class="rc-path"><strong>{c.name || 'unnamed device'}</strong> · {c.scopes.join(', ')}</span>
                <span class="rc-state">pending until {fmtDate(c.expiresAt)}</span>
                <button class="rc-rm" onclick={() => dropPairCode(c)} title="Cancel" aria-label="Cancel pairing code {c.name}"><Icon name="close" size={13} /></button>
              </li>
            {/each}
          </ul>
        {/if}
      {:else}
        <p class="hint">Tokens are managed by the signed-in owner, or from this machine while auth is off.</p>
      {/if}
      {#if authMsg}<p class="status" style="margin-top:var(--space-8)">{authMsg}</p>{/if}
    </div>
    {/if}


    <div class="card" id="pset-extensions" data-sec>
      <h2>Extensions</h2>
      <p class="hint">Features that come as a whole: page, background work, settings and the tools sessions get. An extension switched off is gone from the navigation, stops its background work, and new sessions no longer get its tools (running ones keep them until they restart). Shared with the desktop and Android apps. Installs and updates go through the launcher.</p>
      <ExtensionSettings />
    </div>

    <div class="card" id="pset-interface" data-sec>
      <h2>Session menu</h2>
      <p class="hint">Optional controls of the session header's ⋯ menu. Click the eye to hide or show each one.</p>
      <ul class="reorder">
        {#each Object.keys(STATUS_BAR_META) as key (key)}
          <li class:row-off={!sbOn(key)}>
            <span class="ro-name">{STATUS_BAR_META[key].label}</span>
            <span class="ro-actions">
              <button class="mini vis" class:off={!sbOn(key)} onclick={() => toggleStatusBar(key)}
                      title={sbOn(key) ? 'Shown — click to hide' : 'Hidden — click to show'}
                      aria-label="Toggle visibility">{#if sbOn(key)}<Icon name="eye" size={13} />{:else}<Icon name="eye-off" size={13} />{/if}</button>
            </span>
          </li>
        {/each}
      </ul>
    </div>

    <div class="card" id="pset-flags" data-sec>
      <h2>Feature flags</h2>
      <p class="hint">Features still being tried out. Off unless you switch them on here; shared with the desktop app.</p>
      <label class="check">
        <input type="checkbox" checked={!!settings.featureFlags?.dockActions}
               onchange={(e) => updateSettings({ featureFlags: { ...settings.featureFlags, dockActions: e.currentTarget.checked } })} />
        <span>Session actions in the context panel: group, tags, pin, incognito, snooze and archive as large buttons at the bottom right</span>
      </label>
      <label class="check">
        <input type="checkbox" checked={settings.sessionSchedules !== false}
               onchange={(e) => updateSettings({ sessionSchedules: e.currentTarget.checked })} />
        <span>Scheduled tasks in a session: <code>/later in 30m …</code>, <code>at 15:00</code>, <code>every 10m</code> or <code>cron …</code> sends a prompt into the same session, with its context, and resumes it if needed. Agent tools from the next launch or resume.</span>
      </label>
      <label class="check">
        <input type="checkbox" checked={!!settings.featureFlags?.multiMachineDrive}
               onchange={(e) => updateSettings({ featureFlags: { ...settings.featureFlags, multiMachineDrive: e.currentTarget.checked } })} />
        <span>Drive remote sessions: reply to, launch and control the sessions of another machine from the hub. Needs the Machines (hub) and Node extensions, on the hub and on each machine.</span>
      </label>
      <label class="check">
        <input type="checkbox" checked={!!settings.featureFlags?.accessControl}
               onchange={(e) => updateSettings({ featureFlags: { ...settings.featureFlags, accessControl: e.currentTarget.checked } })} />
        <span>Access control: password login and device tokens for this hooked (Settings → Access). Stays on while authentication is on, even with this unchecked.</span>
      </label>
      <label class="check">
        <input type="checkbox" checked={!!settings.featureFlags?.proxyAuth}
               onchange={(e) => updateSettings({ featureFlags: { ...settings.featureFlags, proxyAuth: e.currentTarget.checked } })} />
        <span>Sign in through the proxy: an authenticating proxy in front of hooked (oauth2-proxy…) signs the owner in, without the password. Needs <code>HOOKED_PROXY_AUTH_*</code> on the server (docs/kubernetes.md) and the login mode.</span>
      </label>
    </div>
    </div>

    {#if query && !matchCount}
      <div class="no-match">
        <Icon name="search" size={18} />
        <p>No setting matches <strong>“{query}”</strong>.</p>
        <button class="chip" onclick={() => (query = '')}>Clear search</button>
      </div>
    {/if}

    </div>
  </div>
</section>

<style>
  #view-settings { overflow-y: auto; padding: var(--space-26); }
  .set-wrap { display: flex; align-items: flex-start; gap: var(--space-32); max-width: 1000px; margin: 0 auto; }
  .set-nav { position: sticky; top: 0; flex: 0 0 190px; width: 190px; display: flex; flex-direction: column; gap: var(--space-2); padding-top: var(--space-40); }
  .set-nav a { display: block; padding: var(--space-7) var(--space-10); border-radius: var(--radius-8); font-size: var(--t-ui); font-weight: 600; color: var(--muted); text-decoration: none; transition: background .12s, color .12s; }
  .set-nav a:hover { color: var(--text); background: var(--hover); }
  .set-nav a.active { color: var(--accent); background: var(--accent-soft); }
  .settings { flex: 1; min-width: 0; max-width: 720px; }
  .card { scroll-margin-top: 64px; }   /* clears the sticky search bar */
  h1 { font-size: var(--t-head); line-height: var(--lh-head); font-weight: 800; letter-spacing: -.01em; margin: 0 0 var(--space-4); }
  .lead { color: var(--muted); margin: 0 0 var(--space-22); font-size: var(--t-ui); }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-14); padding: var(--space-22) var(--space-24); margin-bottom: var(--space-20); }
  h2 { font-size: var(--t-title); line-height: var(--lh-title); font-weight: 800; margin: 0 0 var(--space-4); }
  @media (max-width: 780px) {
    .set-nav { display: none; }
    .settings { max-width: none; }
  }
  .hint { color: var(--muted); font-size: var(--t-ui); margin: 0 0 var(--space-14); }
  .chips { display: flex; gap: var(--space-8); flex-wrap: wrap; }
  .chip { background: var(--bg3); border: 1px solid var(--border); color: var(--text); border-radius: var(--radius-20); padding: var(--space-6) var(--space-14); cursor: pointer; font-size: var(--t-ui); font-weight: 600; }
  .chip:hover { border-color: var(--border2); }
  .chip.active { background: var(--accent-soft); border-color: var(--accent); color: var(--accent-d); }
  .chips[role="radiogroup"] .chip:disabled { opacity: .5; cursor: default; }
  .reorder { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--space-6); }
  .reorder li { display: flex; align-items: center; gap: var(--space-12); background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius-8); padding: var(--space-8) var(--space-12); }
  .ro-name { flex: 1; font-weight: 600; font-size: var(--t-body); }
  .ro-actions { display: flex; gap: var(--space-4); }
  .mini { background: var(--surface); border: 1px solid var(--border); color: var(--text); border-radius: var(--radius-6); width: 28px; height: 26px; cursor: pointer; font-size: var(--t-micro); }
  .mini:hover:not(:disabled) { border-color: var(--accent); color: var(--accent-d); }
  .mini:disabled { opacity: .35; cursor: default; }
  .cmd-row { display: flex; align-items: center; gap: var(--space-10); flex-wrap: wrap; }
  .cmd-input { flex: 1; min-width: 240px; background: var(--surface); border: 1px solid var(--border2); border-radius: var(--radius-8); padding: var(--space-9) var(--space-12); color: var(--text); font-size: var(--t-ui); font-family: inherit; }
  .cmd-input:focus { outline: none; border-color: var(--accent); }
  .sp-input { width: 100%; box-sizing: border-box; resize: vertical; font-family: var(--mono); line-height: 1.5; }
  .save { background: var(--accent); border: none; color: #fff; border-radius: var(--radius-8); padding: var(--space-9) var(--space-16); cursor: pointer; font-weight: 600; font-size: var(--t-ui); }
  .save:hover { background: var(--accent-d); }
  .status { color: var(--muted); font-size: var(--t-ui); }
  .rc-list { list-style: none; padding: 0; margin: var(--space-14) 0 0; display: flex; flex-direction: column; gap: var(--space-6); }
  .rc-row { display: flex; align-items: center; gap: var(--space-10); background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius-8); padding: var(--space-8) var(--space-12); }
  .rc-dot { flex: 0 0 auto; width: 8px; height: 8px; border-radius: var(--radius-round); background: var(--muted); }
  .rc-dot.on { background: #12b76a; }
  .rc-path { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--t-ui); font-family: var(--mono, ui-monospace, monospace); }
  .rc-state { flex: 0 0 auto; color: var(--muted); font-size: var(--t-meta); }
  .rc-rm { flex: 0 0 auto; background: var(--surface); border: 1px solid var(--border); color: var(--muted); border-radius: var(--radius-6); width: 26px; height: 24px; cursor: pointer; font-size: var(--t-micro); }
  .rc-rm:hover { border-color: #f04438; color: #f04438; }
  .wt-row { flex-wrap: wrap; }
  .wt-row .rc-state { display: flex; flex-wrap: wrap; gap: var(--space-4); }
  .wt-row .badge { margin-left: 0; text-decoration: none; }
  .wt-branch { margin-left: var(--space-10); color: var(--muted); }
  .wt-instr { width: 100%; box-sizing: border-box; resize: vertical; font-family: inherit; margin-top: var(--space-2); }
  .badge { display: inline-block; margin-left: var(--space-6); padding: 1px var(--space-8); border-radius: var(--radius-20); font-size: var(--t-micro); font-weight: 600; background: var(--bg3); border: 1px solid var(--border); color: var(--muted); vertical-align: middle; }
  .badge.dirty { color: var(--accent-d); border-color: var(--accent); background: var(--accent-soft); }
  .chip.danger { color: #b42318; border-color: #f0a99f; background: #fef3f2; }
  .chip.danger:hover { border-color: #d92d20; }
  /* Filtre des modèles : une ligne par famille (libellé à gauche, pilules de versions à droite). */
  .mf-row { display: flex; align-items: center; gap: var(--space-12); padding: var(--space-6) 0; flex-wrap: wrap; }
  .mf-fam { flex: 0 0 70px; font-size: var(--t-meta); font-weight: 700; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); }
  /* Sub-sections of the « Visible models » card: one block per catalogue. */
  .mf-sec { font-size: var(--t-meta); font-weight: 700; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); margin: var(--space-16) 0 var(--space-6); }
  .mf-sec:first-of-type { margin-top: var(--space-4); }
  /* Flat list (no families): the pills take the whole width. */
  .mf-flat { margin-top: var(--space-6); }
  /* La famille reste sur la même ligne que ses pilules, qui débordent en interne (Opus en a 8). */
  .mf-row .chips { flex: 1 1 0; min-width: 0; }
  .mf-row .chip { display: inline-flex; align-items: center; gap: var(--space-5); padding: var(--space-5) var(--space-12); }
  .mf-locked { cursor: default; color: var(--muted); opacity: .75; }
  .tok { font-family: var(--mono); font-size: var(--t-meta); word-break: break-all; user-select: all; }
  .check { display: flex; align-items: flex-start; gap: var(--space-10); font-size: var(--t-ui); margin-bottom: var(--space-10); cursor: pointer; }
  .check:last-child { margin-bottom: 0; }
  .check input { margin-top: var(--space-2); }
  .check code { font-size: var(--t-meta); background: var(--bg3); padding: 1px var(--space-5); border-radius: var(--radius-4); }
  .restart-notice { display: flex; align-items: center; justify-content: space-between; gap: var(--space-12); background: var(--accent-soft); border: 1px solid var(--accent); color: var(--accent-d); border-radius: var(--radius-8); padding: var(--space-10) var(--space-12); margin-bottom: var(--space-14); font-size: var(--t-ui); }
  /* bouton œil (masquer/afficher) + lignes masquées + aperçus (sous-onglets & barre de statut). */
  .vis { font-size: var(--t-meta); }
  .vis.off { color: var(--muted); }
  .mini.vis:disabled { opacity: .3; }
  .row-off { opacity: .55; }
  .row-off .ro-name { text-decoration: line-through; }
  /* Claude Code card: resolved binary path + running→installed version + wide restart button. */
  .path { display: inline-block; margin-left: var(--space-8); font-size: var(--t-micro); color: var(--muted); max-width: 340px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: middle; }
  .ver { font-size: var(--t-meta); color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .mini.wide { width: auto; padding: 0 var(--space-12); font-weight: 600; }
  .mini.danger { width: auto; padding: 0 var(--space-12); font-weight: 600; color: #b42318; border-color: #f0a99f; background: #fef3f2; }
  .mini.danger:hover:not(:disabled) { border-color: #d92d20; color: #b42318; }

  .taglist { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--space-2); }
  .taglist li { display: flex; align-items: center; gap: var(--space-10); padding: var(--space-6) var(--space-4); border-bottom: 1px solid var(--border); }
  .taglist li:last-child { border-bottom: 0; }
  .taglist .pt-pill {
    font-family: var(--mono); font-size: var(--t-micro); font-weight: 600; line-height: 1.7;
    color: var(--c); background: color-mix(in srgb, var(--c) 13%, transparent);
    border-radius: var(--radius-6); padding: 1px var(--space-8);
  }
  .dg-field { display: flex; align-items: center; gap: var(--space-8); font-size: var(--t-ui); color: var(--muted); }
  .dg-sel { background: var(--surface); border: 1px solid var(--border2); border-radius: var(--radius-8); padding: var(--space-7) var(--space-10); color: var(--text); font-size: var(--t-ui); font-family: inherit; }
  .dg-sel:focus { outline: none; border-color: var(--accent); }
  .dg-sel:disabled { opacity: .5; }
  .tl-count { color: var(--muted); font-size: var(--t-meta); }

  /* The settings kit of extension sections (docs/extensions.md, "Settings section"): the classes of
     the core cards, offered to an extension's ui/Settings.svelte, whose own styles are scoped. */
  .ext-card :global(h2) { font-size: var(--t-title); line-height: var(--lh-title); font-weight: 800; margin: 0 0 var(--space-4); }
  .ext-card :global(.hint) { color: var(--muted); font-size: var(--t-ui); margin: 0 0 var(--space-14); }
  .ext-card :global(.check) { display: flex; align-items: flex-start; gap: var(--space-10); font-size: var(--t-ui); margin-bottom: var(--space-10); cursor: pointer; }
  .ext-card :global(.check:last-child) { margin-bottom: 0; }
  .ext-card :global(.check input) { margin-top: var(--space-2); }
  .ext-card :global(.check code) { font-size: var(--t-meta); background: var(--bg3); padding: 1px var(--space-5); border-radius: var(--radius-4); }
  .ext-card :global(.cmd-row) { display: flex; align-items: center; gap: var(--space-10); flex-wrap: wrap; }
  .ext-card :global(.cmd-input) { flex: 1; min-width: 240px; background: var(--surface); border: 1px solid var(--border2); border-radius: var(--radius-8); padding: var(--space-9) var(--space-12); color: var(--text); font-size: var(--t-ui); font-family: inherit; }
  .ext-card :global(.cmd-input:focus) { outline: none; border-color: var(--accent); }
  .ext-card :global(.save) { background: var(--accent); border: none; color: #fff; border-radius: var(--radius-8); padding: var(--space-9) var(--space-16); cursor: pointer; font-weight: 600; font-size: var(--t-ui); }
  .ext-card :global(.save:hover) { background: var(--accent-d); }
  .ext-card :global(.status) { color: var(--muted); font-size: var(--t-ui); }
  .ext-card :global(.rc-list) { list-style: none; padding: 0; margin: var(--space-14) 0 0; display: flex; flex-direction: column; gap: var(--space-6); }
  .ext-card :global(.rc-row) { display: flex; align-items: center; gap: var(--space-10); background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius-8); padding: var(--space-8) var(--space-12); }
  .ext-card :global(.rc-dot) { flex: 0 0 auto; width: 8px; height: 8px; border-radius: var(--radius-round); background: var(--muted); }
  .ext-card :global(.rc-dot.on) { background: #12b76a; }
  .ext-card :global(.rc-dot.err) { background: #f04438; }
  .ext-card :global(.rc-path) { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--t-ui); font-family: var(--mono, ui-monospace, monospace); }
  .ext-card :global(.rc-state) { flex: 0 0 auto; color: var(--muted); font-size: var(--t-meta); }
  .ext-card :global(.rc-rm) { flex: 0 0 auto; background: var(--surface); border: 1px solid var(--border); color: var(--muted); border-radius: var(--radius-6); width: 26px; height: 24px; cursor: pointer; font-size: var(--t-micro); }
  .ext-card :global(.rc-rm:hover) { border-color: #f04438; color: #f04438; }
  .ext-card :global(.wt-row) { flex-wrap: wrap; }
  .ext-card :global(.wt-row .rc-state) { display: flex; flex-wrap: wrap; gap: var(--space-4); }
  .ext-card :global(.wt-row .badge) { margin-left: 0; text-decoration: none; }
  .ext-card :global(.wt-branch) { margin-left: var(--space-10); color: var(--muted); }
  .ext-card :global(.badge) { display: inline-block; margin-left: var(--space-6); padding: 1px var(--space-8); border-radius: var(--radius-20); font-size: var(--t-micro); font-weight: 600; background: var(--bg3); border: 1px solid var(--border); color: var(--muted); vertical-align: middle; }
  .ext-card :global(.badge.dirty) { color: var(--accent-d); border-color: var(--accent); background: var(--accent-soft); }
  .ext-card :global(.dg-field) { display: flex; align-items: center; gap: var(--space-8); font-size: var(--t-ui); color: var(--muted); }
  .ext-card :global(.dg-sel) { background: var(--surface); border: 1px solid var(--border2); border-radius: var(--radius-8); padding: var(--space-7) var(--space-10); color: var(--text); font-size: var(--t-ui); font-family: inherit; }
  .ext-card :global(.dg-sel:focus) { outline: none; border-color: var(--accent); }
  .ext-card :global(.dg-sel:disabled) { opacity: .5; }
  .ext-card :global(.sc-section) { font-size: var(--t-micro); font-weight: 700; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); margin: var(--space-14) 0 var(--space-6); }
  .ext-card :global(.mini) { background: var(--surface); border: 1px solid var(--border); color: var(--text); border-radius: var(--radius-6); width: 28px; height: 26px; cursor: pointer; font-size: var(--t-micro); }
  .ext-card :global(.mini:hover:not(:disabled)) { border-color: var(--accent); color: var(--accent-d); }
  .ext-card :global(.mini:disabled) { opacity: .35; cursor: default; }
  .tl-actions { margin-left: auto; display: flex; gap: var(--space-6); }
  .tl-empty { margin: 0; }

  /* Keyboard shortcuts */
  .sc-section { font-size: var(--t-micro); font-weight: 700; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); margin: var(--space-14) 0 var(--space-6); }
  .sc-section:first-of-type { margin-top: 0; }
  .sc-actions { display: flex; gap: var(--space-4); align-items: center; }
  .sc-key {
    display: inline-flex; align-items: center; gap: var(--space-4);
    font: 12px/1 var(--mono); color: var(--text);
    background: var(--bg3); border: 1px solid var(--border); border-radius: var(--radius-6);
    padding: var(--space-4) var(--space-10); cursor: pointer; white-space: nowrap;
    transition: border-color .12s, background .12s;
  }
  .sc-key:hover { border-color: var(--accent); background: var(--accent-soft); }
  .sc-recording {
    display: inline-flex; align-items: center;
    font: 12px/1 var(--mono); color: var(--accent);
    background: var(--accent-soft); border: 2px solid var(--accent); border-radius: var(--radius-6);
    padding: var(--space-4) var(--space-10); white-space: nowrap; outline: none;
    animation: sc-pulse 1s ease-in-out infinite;
  }
  @keyframes sc-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .6; } }

  /* Search: sticky so it stays reachable while scrolling; cards slide under its opaque background. */
  .set-search { position: sticky; top: 0; z-index: 2; background: var(--bg); padding: var(--space-6) 0 var(--space-14); margin-bottom: var(--space-6); }
  .set-search-box { position: relative; display: flex; align-items: center; }
  .set-search-icon { position: absolute; left: 12px; display: flex; color: var(--muted); pointer-events: none; }
  .set-search input { width: 100%; box-sizing: border-box; padding: var(--space-9) var(--space-40) var(--space-9) var(--space-36); border-radius: var(--radius-10); font-size: var(--t-body); }
  .set-search input::-webkit-search-cancel-button { -webkit-appearance: none; display: none; }
  .set-search-clear { position: absolute; right: 8px; display: flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: var(--radius-6); border: 1px solid var(--border); background: var(--surface); color: var(--muted); cursor: pointer; }
  .set-search-clear:hover { border-color: var(--accent); color: var(--accent-d); }
  .no-match { display: flex; flex-direction: column; align-items: center; gap: var(--space-10); padding: var(--space-36) var(--space-24); border: 1px dashed var(--border2); border-radius: var(--radius-14); color: var(--muted); text-align: center; }
  .no-match p { margin: 0; font-size: var(--t-body); }
</style>
