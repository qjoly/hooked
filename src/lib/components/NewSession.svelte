<script>
  import { onMount, untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { data, ui, settings, updateSettings, groupName, account, openModal } from '#lib/state.svelte.js';
  import { getDefaults, getUsage, getWorktreeBases, getProviderOptions, getProfiles, getHubNodes, getProviders, getSettings } from '#lib/api.js';
  import { launchMachines, launchedSession } from '#lib/remote.js';
  import { extensions } from '#lib/extensions.svelte.js';
  import Composer from './Composer.svelte';
  import ModelEffort from './ModelEffort.svelte';
  import Icon from '#lib/components/Icon.svelte';
  import { defaultModelForQuota, isFableModel, isQuotaExhausted, filterModelOpts } from '#lib/models.js';
  import { knownProjects } from '#lib/projects.js';
  import { modeMeta, shortModel, isActiveSession } from '#lib/format.js';
  import { multiProvider, effectiveProvider, enabledProviderIds, providerInfo, hiddenModelsFor, can } from '#lib/providers.js';
  import { isCompatible } from '#lib/profiles.js';

  // Machine (multi-machine hub): where the session is launched. The picker only shows once the hub
  // has a machine (GET /api/hub/nodes answers 404 while the hub extension is off). Another machine's
  // projects are those of its sessions in the merged list plus its favourites, and its pickers
  // (providers, models, profiles, defaults) come from its own API (/n/<node>/api/…); the launch is
  // POST /n/<node>/api/launch, which that machine may refuse (its hub.json allow.launch).
  let hubNodes = $state([]);
  onMount(async () => { try { hubNodes = (await getHubNodes()).nodes || []; } catch (_) {} });
  const machines = $derived(launchMachines(hubNodes));
  // Che workspaces (the hub extension, featureFlags.cheWorkspaces): a session in a fresh workspace
  // is created on the Machines page (repo, branch, prompt), offered here as one more target.
  const cheOn = $derived(!!extensions.list.find((e) => e.id === 'hub')?.active && settings.featureFlags?.cheWorkspaces === true);
  let machine = $state(untrack(() => page.url.searchParams.get('node') || null));
  const machineLabel = $derived(machines.find((m) => m.id === machine)?.label || 'This machine');
  // The chosen machine's settings and providers; this machine's come from the shared state.
  let mcfg = $state(null);
  $effect(() => {
    const n = machine;
    untrack(() => { mcfg = null; });
    if (!n) return;
    let alive = true;
    Promise.all([getSettings(n).catch(() => ({})), getProviders(n).catch(() => null)]).then(([st, pr]) => {
      if (alive) mcfg = { settings: st || {}, providers: pr?.enabled || { claude: true }, providerList: pr?.providers || [] };
    });
    return () => { alive = false; };
  });
  const cfg = $derived(machine ? (mcfg?.settings || {}) : settings);
  const provs = $derived(machine ? (mcfg?.providers || { claude: true }) : data.providers);
  const provList = $derived(machine ? (mcfg?.providerList || []) : data.providerList);
  // The sessions of the chosen machine (its projects, live counts and branches).
  const machineSessions = $derived(data.sessions.filter((s) => (s.node || null) === machine));
  function pickMachine(id) {
    pop = null;
    if (id === machine) return;
    machine = id;
    // Another machine: its projects, profiles and defaults. Re-derive everything from them.
    selected = null; search = ''; customCwd = ''; projectTouched = false;
    picked = false; seededFor = null; pickedProvider = false; profileTouched = false; profileId = '';
    worktree = false;
  }

  const projs = $derived(knownProjects(machineSessions, cfg.favoriteProjects || []));

  // Pastille duotone du picker : teinte déterministe par chemin, pour qu'un projet garde sa
  // couleur d'une visite à l'autre. Jetons uniquement (fonds soft via les triplets --*-rgb),
  // donc light / dark / scheme legacy résolvent tout seuls.
  const HUES = [
    ['var(--accent)', 'rgba(var(--accent-rgb),.12)'],
    ['var(--info)', 'rgba(var(--info-rgb),.12)'],
    ['var(--success)', 'rgba(var(--success-rgb),.12)'],
    ['var(--warn)', 'rgba(var(--warn-rgb),.14)'],
    ['var(--background)', 'rgba(var(--bgjob-rgb),.12)'],
  ];
  function hue(cwd) {
    let h = 0;
    for (let i = 0; i < cwd.length; i++) h = (h * 31 + cwd.charCodeAt(i)) | 0;
    return HUES[Math.abs(h) % HUES.length];
  }

  // Épingle/désépingle un projet (maj optimiste du miroir réactif puis persistance côté serveur).
  function toggleFavorite(cwd) {
    if (machine) return; // another machine's favourites are its own settings
    const cur = settings.favoriteProjects || [];
    const next = cur.includes(cwd) ? cur.filter((p) => p !== cwd) : [...cur, cwd];
    settings.favoriteProjects = next;
    updateSettings({ favoriteProjects: next });
  }

  let composer = $state(null);
  let search = $state('');
  let selected = $state(null);
  let customCwd = $state('');
  // Placeholders until the provider's options arrive (cf. the seeding effect below).
  let model = $state('');
  let effort = $state('');
  let mode = $state('default'); // launch permission mode
  // Agent provider (any provider of the settings, cf. #lib/providers.js): starts on the settings'
  // default provider, and is pinned to the only one when a single provider is enabled (the picker
  // is hidden then).
  // A provider on the Claude account (`account`) is offered only when it can run somewhere: the
  // account is signed in (or not known yet), or, for one with connection profiles, a profile has an
  // account of its own or is a server (LM Studio). Another machine's account is its own business:
  // its providers are offered as it reports them.
  let profiles = $state([]);
  const profileUsable = $derived(profiles.some((p) => p.hasAccount || isCompatible(p)));
  const launchable = $derived(Object.fromEntries(Object.entries(provs || {}).map(([id, on]) => [id,
    !!on && (!!machine || account.loggedIn !== false || !can(id, 'account', provList) || (profileUsable && can(id, 'profiles', provList)))])));
  let provider = $state(untrack(() => effectiveProvider(launchable, settings.defaultProvider, data.providerList)));
  const showProviderPicker = $derived(multiProvider(launchable));
  const providerIds = $derived(enabledProviderIds(launchable, provList));
  // Until a provider is picked by hand, the form follows the settings' default provider: the
  // settings can arrive after the form opens (a page load on /new). Once picked, the choice only
  // moves when that provider gets switched off.
  let pickedProvider = false;
  $effect(() => {
    const p = launchable;
    const wanted = cfg.defaultProvider, list = provList;
    untrack(() => {
      if (!pickedProvider || !p[provider]) provider = effectiveProvider(p, wanted || provider, list);
    });
  });
  const pinfo = $derived(providerInfo(provider, provList));
  // Connection profiles only for a provider that has them.
  const hasProfiles = $derived(can(provider, 'profiles', provList));
  // Every provider's pickers come from /api/provider-options (models, effort levels, modes).
  let opts = $state(null);
  let optsFor = $state(null);
  $effect(() => {
    const p = provider, n = machine;
    let alive = true;
    untrack(() => { optsFor = null; });
    getProviderOptions(p, false, n).then((o) => { if (alive) { opts = o; optsFor = p; } }).catch(() => {});
    return () => { alive = false; };
  });
  let worktree = $state(false);
  let wtBase = $state('');
  let wtBranch = $state('');
  let bases = $state(null);
  let ephemeral = $state(false);

  // The default folder (Settings → Default folder), shown in the project picker.
  let claudeDefaults = $state(null);
  $effect(() => {
    const n = machine;
    let alive = true;
    untrack(() => { claudeDefaults = null; });
    getDefaults(n).then((d) => { if (alive) claudeDefaults = d; }).catch(() => {});
    return () => { alive = false; };
  });

  // Connection profiles (profiles.json): where the session sends its requests. The picker only
  // shows when there is a choice, i.e. beyond the implicit default profile.
  let profileId = $state('');
  $effect(() => {
    const n = machine;
    let alive = true;
    untrack(() => { profiles = []; });
    getProfiles(n).then((r) => { if (alive) profiles = r.profiles || []; }).catch(() => {});
    return () => { alive = false; };
  });
  // The account chosen as the default (account menu → "Use for new sessions") starts selected, until
  // the user picks one themselves. It has to still exist and have an account of its own: a removed
  // one falls back to the main account. Reactive because the settings can arrive after this page
  // mounts, on a direct load.
  let profileTouched = false;
  $effect(() => {
    const d = cfg.defaultProfile, list = profiles; // tracked before the guard (Svelte 5 trap)
    if (profileTouched || !list.length) return;
    untrack(() => { profileId = d && list.some((p) => p.id === d && p.hasAccount) ? d : ''; });
  });
  const profile = $derived(hasProfiles ? profiles.find((p) => p.id === profileId) || null : null);
  const compatible = $derived(isCompatible(profile));
  function pickProfile(id) {
    profileTouched = true;
    // The model of another server: empty until ModelEffort fills in the first one it offers. The
    // provider's defaults would not mean anything there.
    picked = isCompatible(profiles.find((p) => p.id === id));
    if (picked) model = '';
  }

  // Fable's own weekly quota (same source as the TopBar gauges). It says nothing about the 5h / 7d
  // buckets: it is a limit SCOPED to the model, and once it is full, launching on Fable does not
  // degrade gracefully — the session errors out on its first turn. Hence the fallback of the
  // DEFAULT model to "Opus (default)" (cf. defaultModelForQuota), for a provider on rate limits.
  let fableQuota = $state(null);
  // Of the account the session is about to run on: another profile's account has its own quota,
  // and a server with no account (LM Studio…) has none.
  $effect(() => {
    ui.tick; // dependency: re-fetch on every live tick — the quota can free up (weekly reset)
    const pid = profileId, n = machine;
    let alive = true;
    getUsage(pid || undefined, n).then((u) => { if (alive) fableQuota = u?.account?.fable ?? null; }).catch(() => {});
    return () => { alive = false; };
  });
  const rateLimited = $derived(can(provider, 'rateLimits', provList));
  // The configured default BEFORE the fallback: the one the warning names. hooked's Settings → New
  // session for a provider that takes them, else its own `defaultModel`, else its options' choice.
  const sd = $derived(pinfo.settingsDefaults ? { model: cfg.defaultModel, effort: cfg.defaultEffort, mode: cfg.defaultMode } : {});
  const wantedModel = $derived(sd.model || pinfo.defaultModel || opts?.activeModel || '');
  const fableFallback = $derived(rateLimited && isFableModel(wantedModel) && isQuotaExhausted(fableQuota));

  // Levels of the selected model, else the provider's list (none: no effort to pick).
  const optIds = $derived(optsFor === provider ? (opts?.models || []).map((m) => m.alias || m.name) : []);
  const levels = $derived(optsFor === provider
    ? ((opts.models || []).find((m) => (m.alias || m.name) === model)?.thinking || opts.thinkingLevels || [])
    : []);

  // Until the user touches the pickers, model / effort / mode follow the provider's defaults
  // (tracked deps read BEFORE the guard, cf. Svelte 5 reactivity rule). A switch of provider
  // starts over; an effort the picked model does not support falls back.
  let picked = false;
  let seededFor = null;
  $effect(() => {
    const p = provider, o = opts, ready = optsFor === provider;
    const want = wantedModel, d = sd, q = fableQuota, rl = rateLimited, comp = compatible;
    const lv = levels, ids = optIds, m = model;
    if (!ready || !o) return;
    untrack(() => {
      if (seededFor !== p) { seededFor = p; picked = false; }
      if (!picked && !comp) {
        // The default never lands on a hidden model when a visible one exists.
        const visible = filterModelOpts(ids.map((id) => [id, id]), hiddenModelsFor(p, cfg, provList)).map(([id]) => id);
        let next = want || visible[0] || ids[0] || '';
        if (visible.length && !visible.includes(next) && ids.includes(next)) next = visible[0];
        model = rl ? defaultModelForQuota(next, q) : next;
        const modes = o.modes || [];
        const wantMode = d.mode || o.defaultMode || 'default';
        mode = !modes.length || modes.some((x) => x.id === wantMode) ? wantMode : modes[0].id;
      }
      if (!lv.length) effort = '';
      else if (!picked || !lv.includes(effort)) {
        const e = d.effort || pinfo.defaultEffort || o.defaultEffort;
        effort = e && lv.includes(e) ? e : (lv.includes('high') ? 'high' : lv[0]);
      }
      void m;
    });
  });

  // The search lives in the project popover: it filters the list there and never moves the
  // selection (the composer's project is what the chip shows).
  const hits = $derived.by(() => {
    const q = search.toLowerCase().trim();
    return projs.filter(([c, name]) => !q || (name + ' ' + c).toLowerCase().includes(q));
  });
  // Default selection: the `?project=` preset, else the first project, else the default folder.
  // The session list can arrive after the page opens (a direct load on /new): until the user picks
  // a project, the default follows it, so it does not stay stuck on the default folder.
  let projectTouched = false;
  $effect(() => {
    const first = projs.length ? projs[0][0] : null; // tracked before the guard (Svelte 5 trap)
    if (selected === '__default' && first && !projectTouched && !page.url.searchParams.get('project')) { selected = first; return; }
    if (selected !== null) return;
    const preset = page.url.searchParams.get('project');
    if (preset && !projs.some(([c]) => c === preset)) { customCwd = preset; selected = '__custom'; }
    else if (preset) selected = preset;
    else selected = projs.length ? projs[0][0] : '__default';
  });

  // Live sessions and last known git branch per project (main checkout, like knownProjects). Both
  // come from the session list already in memory: no extra request.
  const projStats = $derived.by(() => {
    const m = new Map();
    for (const s of machineSessions) {
      if (!s.project) continue;
      const key = s.worktreeOf || s.project;
      const e = m.get(key) || { live: 0, branch: '', at: '' };
      if (isActiveSession(s)) e.live++;
      // the branch of the checkout itself, not of one of its worktrees
      if (s.project === key && s.gitBranch && String(s.lastActivity || '') > e.at) { e.branch = s.gitBranch; e.at = String(s.lastActivity || ''); }
      m.set(key, e);
    }
    return m;
  });
  const liveIn = (c) => projStats.get(c)?.live || 0;
  const pinned = $derived(hits.filter(([, , fav]) => fav));
  const recent = $derived(hits.filter(([, , fav]) => !fav));
  const recentChips = $derived(projs.slice(0, 5));
  const baseName = (p) => String(p).replace(/\/+$/, '').split('/').pop() || p;
  const projName = $derived(
    selected === '__default' ? 'Default folder'
      : selected === '__custom' ? (customCwd.trim() ? baseName(customCwd.trim()) : 'Other folder')
      : (projs.find(([c]) => c === selected)?.[1] || (selected ? baseName(selected) : '…')),
  );
  const projPath = $derived(selected === '__default' ? (claudeDefaults?.workspace || '') : selected === '__custom' ? customCwd.trim() : selected || '');
  const projHue = $derived(selected && selected !== '__default' && selected !== '__custom' ? hue(selected) : ['var(--accent)', 'var(--accent-soft)']);
  const projBranch = $derived(selected && !selected.startsWith('__') ? projStats.get(selected)?.branch || '' : '');
  const projLive = $derived(selected && !selected.startsWith('__') ? liveIn(selected) : 0);

  // ----- chip popovers (project, model) -----
  // One open at a time. A press outside its wrapper or Escape closes it.
  let pop = $state(null);
  let searchEl = $state(null);
  function togglePop(name) {
    pop = pop === name ? null : name;
    if (pop === 'project') { search = ''; queueMicrotask(() => searchEl?.focus()); }
  }
  function onWindowPointer(e) {
    if (pop && !e.target.closest?.('.ns-popwrap')) pop = null;
  }
  function onWindowKey(e) {
    if (e.key === 'Escape' && pop) { e.preventDefault(); const was = pop; pop = null; document.querySelector(`[data-pop="${was}"]`)?.focus(); }
  }
  function pick(c) {
    projectTouched = true;
    selected = c;
    pop = null;
    composer?.focus();
  }
  function onSearchKey(e) {
    if (e.key === 'Enter') { e.preventDefault(); if (hits.length) pick(hits[0][0]); }
  }

  // Chip labels: the provider's modes, with the dashboard's labels for the ones it knows.
  const modeOpts = $derived((optsFor === provider ? opts?.modes || [] : []).map((m) => [m.id, m.label && m.label !== m.id ? m.label : modeMeta(m.id).label]));
  // The chip shows the short name ("Normal" of "Normal — ask before command"), the menu the full one.
  const modeText = $derived(String(modeOpts.find(([v]) => v === mode)?.[1] || modeMeta(mode).label).split(/\s+[—–-]\s+/)[0]);
  // Named whenever there is a choice of account, the main one included.
  const profileLabel = $derived(hasProfiles && profiles.length > 1 ? profiles.find((p) => (profileId ? p.id === profileId : p.implicit))?.label || '' : '');
  const bareId = (id) => (String(id).includes('/') ? String(id).slice(String(id).indexOf('/') + 1) : id);
  const modelText = $derived.by(() => {
    const m = model ? shortModel(bareId(model)) : 'agent default';
    const e = compatible || !levels.length ? '' : effort;
    return m + (e ? ' · ' + e : '');
  });

  // '' = no folder: the server runs the session in the default folder (cf. workspaceDir).
  const cwd = $derived(selected === '__custom' ? customCwd.trim() : selected === '__default' ? '' : selected);

  $effect(() => {
    const dir = cwd, on = worktree, n = machine;
    untrack(() => { bases = null; wtBase = ''; });
    if (!on || !dir || !dir.startsWith('/')) return;
    let stale = false;
    getWorktreeBases(dir, n)
      .then((b) => { if (!stale) bases = b; })
      .catch(() => { if (!stale) bases = { error: 'not a git repository' }; });
    return () => { stale = true; };
  });
  const worktreeSpec = $derived(worktree ? { base: wtBase.trim() || undefined, branch: wtBranch.trim() || undefined } : false);
  // `?group=<id>` (a group's « + ») : the new session joins that group.
  const groupWith = $derived(page.url.searchParams.get('group') || null);
  // `?folder=<id>` (a sidebar folder's « + »).
  const folder = $derived(ui.folders.find((f) => f.id === page.url.searchParams.get('folder')) || null);
  // `/new?prompt=…` fills the composer once (incident.io's "Investigate in a session"…); the
  // project and the provider are still picked here before sending.
  let prefilled = false;
  $effect(() => {
    const p = page.url.searchParams.get('prompt');
    if (p && composer && !prefilled) { prefilled = true; composer.fillText(p); }
  });

  // « Other folder… » : opens the in-browser folder picker (folders of the machine that runs
  // hooked). Closing it leaves the text field for typing a path by hand.
  function chooseFolder() {
    projectTouched = true;
    selected = '__custom';
    pop = null;
    // The folder browser lists this machine's folders: another machine's folder is typed in.
    if (machine) return;
    openModal('folderPicker', { start: customCwd.trim() || claudeDefaults?.workspace || '', title: 'Select a project folder', onPick: (dir) => { customCwd = dir; } });
  }

  // après lancement : on guette l'apparition de la session neuve (cwd + activité postérieure)
  // pour l'ouvrir directement, comme dans une vraie interface de chat.
  // On another machine the session shows up once the hub's list has it (it carries `node`).
  let launched = null;
  let watching = $state(false);
  function onLaunched(dir, sessionId = null) { launched = { since: Date.now(), cwd: dir, node: machine, id: sessionId }; watching = true; }
  $effect(() => {
    if (!watching) return;
    ui.tick;
    untrack(() => {
      const fresh = launchedSession(data.sessions, launched);
      if (fresh) { watching = false; goto('/session/' + encodeURIComponent(fresh.id)); }
    });
  });
</script>

<svelte:window onpointerdown={onWindowPointer} onkeydown={onWindowKey} />

{#snippet folderChip(c, size = 13)}
  {@const [hc, hbg] = c ? hue(c) : ['var(--accent)', 'var(--accent-soft)']}
  <span class="ns-fchip" style="background:{hbg}"><Icon name="folder" {size} color={hc} /></span>
{/snippet}

{#snippet projRow(c, name, fav)}
  {@const n = liveIn(c)}
  <div class="ns-pop-row" class:sel={selected === c} role="option" aria-selected={selected === c} tabindex="0"
       onclick={() => pick(c)}
       onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(c); } }}>
    {@render folderChip(c)}
    <span class="ns-pop-main"><span class="pn">{name}</span><span class="pp">{c}</span></span>
    {#if n}<span class="ns-live" title="{n} running session{n > 1 ? 's' : ''}"><span class="ns-live-dot"></span>{n} live</span>{/if}
    {#if !machine}<button class="lf-star" class:on={fav} aria-pressed={fav}
            title={fav ? 'Unpin (remove from favorites)' : 'Pin (add to favorites)'}
            aria-label={fav ? 'Unpin' : 'Pin'}
            onclick={(e) => { e.stopPropagation(); toggleFavorite(c); }}><Icon name="star" size={14} /></button>{/if}
  </div>
{/snippet}

{#snippet toolbar()}
  <!-- Machine (multi-machine hub) -->
  {#if machines.length || cheOn}
    <span class="ns-popwrap">
      <button type="button" class="ns-chip" data-pop="machine" aria-haspopup="listbox" aria-expanded={pop === 'machine'}
              title="Machine the session runs on" onclick={() => togglePop('machine')}>
        <Icon name="monitor" size={14} /><span class="ns-chip-txt">{machineLabel}</span><Icon name="chevron-down" size={13} class="ns-caret" />
      </button>
      {#if pop === 'machine'}
        <div class="ns-pop ns-pop-machine" role="listbox" aria-label="Machine">
          {#each machines as m (m.id ?? '')}
            <div class="ns-pop-row" class:sel={machine === m.id} role="option" aria-selected={machine === m.id} tabindex="0"
                 title={m.id ? `Launch on the machine ${m.label}` : 'Launch on this machine'}
                 onclick={() => pickMachine(m.id)}
                 onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickMachine(m.id); } }}>
              <span class="ns-pop-main"><span class="pn">{m.label}</span></span>
            </div>
          {/each}
          {#if cheOn}
            <div class="ns-pop-sep"></div>
            <a class="ns-pop-row muted" href="/machines/workspaces?new=1" title="Launch in a fresh Eclipse Che workspace (repository, branch, prompt)">
              <Icon name="package" size={13} /><span class="ns-pop-main"><span class="pn">Che workspace…</span></span>
            </a>
          {/if}
        </div>
      {/if}
    </span>
  {/if}
  <!-- Project -->
  <span class="ns-popwrap">
    <button type="button" class="ns-chip ns-chip-proj" data-pop="project" aria-haspopup="listbox" aria-expanded={pop === 'project'}
            style="--ph:{projHue[0]};--pbg:{projHue[1]}" title={projPath || 'Project'} onclick={() => togglePop('project')}>
      <Icon name="folder" size={14} color={projHue[0]} /><span class="ns-chip-txt">{projName}</span><Icon name="chevron-down" size={13} class="ns-caret" />
    </button>
    {#if pop === 'project'}
      <div class="ns-pop ns-pop-proj">
        <label class="ns-pop-search">
          <Icon name="search" size={14} />
          <input bind:this={searchEl} type="search" placeholder="Search a project…" bind:value={search} onkeydown={onSearchKey} aria-label="Search a project" />
        </label>
        <div class="ns-pop-list" role="listbox" aria-label="Projects">
          {#if pinned.length}
            <div class="ns-pop-group">Pinned</div>
            {#each pinned as [c, name, fav] (c)}{@render projRow(c, name, fav)}{/each}
          {/if}
          {#if recent.length}
            <div class="ns-pop-group">Recent</div>
            {#each recent as [c, name, fav] (c)}{@render projRow(c, name, fav)}{/each}
          {/if}
          {#if !hits.length}
            <div class="lf-empty">{search ? 'No project matches.' : 'No project yet: use the default folder, or "Other folder…"'}</div>
          {/if}
          <div class="ns-pop-sep"></div>
          <div class="ns-pop-row" class:sel={selected === '__default'} role="option" aria-selected={selected === '__default'} tabindex="0"
               onclick={() => pick('__default')}
               onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick('__default'); } }}>
            <span class="ns-fchip" style="background:var(--accent-soft)"><Icon name="home" size={13} color="var(--accent)" /></span>
            <span class="ns-pop-main"><span class="pn">Default folder</span><span class="pp">{claudeDefaults?.workspace || 'set in Settings → Default folder'}</span></span>
          </div>
          <div class="ns-pop-row muted" class:sel={selected === '__custom'} role="option" aria-selected={selected === '__custom'} tabindex="0"
               onclick={chooseFolder}
               onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); chooseFolder(); } }}>
            <span class="ns-fchip" style="background:var(--accent-soft)"><Icon name="folder-open" size={13} color="var(--accent)" /></span>
            <span class="ns-pop-main"><span class="pn">Other folder…</span></span>
          </div>
        </div>
      </div>
    {/if}
  </span>

  <!-- Provider -->
  {#if showProviderPicker}
    <label class="ns-chip" class:colored={!!pinfo.color} style={pinfo.color ? `--prov:${pinfo.color}` : ''}
           title={pinfo.description ? `${pinfo.label}: ${pinfo.description}` : pinfo.label}>
      <span class="ns-prov-dot"></span><span class="ns-chip-txt">{pinfo.label}</span><Icon name="chevron-down" size={13} class="ns-caret" />
      <select class="ns-chip-sel" aria-label="Agent provider" value={provider}
              onchange={(e) => { pickedProvider = true; provider = e.currentTarget.value; }}>
        {#each providerIds as pid (pid)}<option value={pid}>{providerInfo(pid, provList).label}</option>{/each}
      </select>
    </label>
  {/if}

  <!-- Model · effort (+ connection profile) -->
  <span class="ns-popwrap">
    <button type="button" class="ns-chip" data-pop="model" aria-haspopup="dialog" aria-expanded={pop === 'model'}
            title={profileLabel ? `Model and effort, on ${profileLabel}` : 'Model and effort'} onclick={() => togglePop('model')}>
      <Icon name="model" size={14} /><span class="ns-chip-txt">{modelText}</span>{#if profileLabel}<span class="ns-chip-sub">{profileLabel}</span>{/if}<Icon name="chevron-down" size={13} class="ns-caret" />
    </button>
    {#if pop === 'model'}
      <div class="ns-pop ns-pop-model" role="dialog" aria-label="Model and effort">
        {#if hasProfiles && profiles.length > 1}
          <label class="ns-pop-field" title="Where this session sends its requests (profiles.json)"><span>Account</span>
            <select class="lf-input" bind:value={profileId} onchange={(e) => pickProfile(e.currentTarget.value)} aria-label="Connection profile">
              {#each profiles as p (p.id)}<option value={p.implicit ? '' : p.id}>{p.label}</option>{/each}
            </select>
          </label>
        {/if}
        <ModelEffort compact {provider} node={machine} profile={hasProfiles ? profileId : ''} bind:model bind:effort onchange={() => (picked = true)} />
        {#if optsFor !== provider}<div class="ns-pi-loading">loading {pinfo.label} options…</div>{/if}
        {#if optsFor === provider && opts?.error}<div class="ns-wt-err"><Icon name="warning" size={13} /> {opts.error}</div>{/if}
      </div>
    {/if}
  </span>

  <!-- Permission mode -->
  {#if modeOpts.length}
    <label class="ns-chip" title="Permission mode at launch">
      <Icon name="lock" size={14} /><span class="ns-chip-txt">{modeText}</span><Icon name="chevron-down" size={13} class="ns-caret" />
      <select class="ns-chip-sel" aria-label="Permission mode" bind:value={mode} onchange={() => { picked = true; }}>
        {#each modeOpts as [v, l] (v)}<option value={v}>{l}</option>{/each}
      </select>
    </label>
  {/if}

  <!-- Toggles -->
  {#if can(provider, 'worktree', provList)}
    <button type="button" class="ns-chip ns-toggle" class:on={worktree} aria-pressed={worktree}
            title="Create a git worktree on a new branch and launch the session in it" onclick={() => (worktree = !worktree)}>
      <Icon name="git-branch" size={14} /><span class="ns-chip-txt">worktree</span>
    </button>
  {/if}
  {#if can(provider, 'ephemeral', provList)}
    <button type="button" class="ns-chip ns-toggle" class:on={ephemeral} aria-pressed={ephemeral}
            title="{pinfo.label} archives the session once the task is done, when it is confident nothing is left to check" onclick={() => (ephemeral = !ephemeral)}>
      <Icon name="archive" size={14} /><span class="ns-chip-txt">ephemeral</span>
    </button>
  {/if}
{/snippet}

{#snippet below()}
  {#if selected === '__custom'}
    <div class="ns-sub-row">
      <Icon name="folder-open" size={14} />
      <input class="lf-input ns-custom" placeholder="/path/to/the/project" bind:value={customCwd} spellcheck="false" aria-label="Project folder" />
      {#if !machine}<button class="ns-browse" onclick={chooseFolder} title="Browse the folders of the machine that runs hooked">Browse…</button>{/if}
    </div>
  {/if}
  {#if worktree && can(provider, 'worktree', provList)}
    <div class="ns-sub-row">
      <Icon name="git-branch" size={14} />
      <label class="ns-wt-field">from
        <input class="lf-input" list="ns-wt-bases" bind:value={wtBase} spellcheck="false"
               placeholder={bases?.defaultBase || 'default branch'} />
      </label>
      <label class="ns-wt-field">branch
        <input class="lf-input" bind:value={wtBranch} spellcheck="false"
               placeholder={cfg.worktrees?.autoName === false ? 'hooked/<random hex>' : 'named from the prompt'} />
      </label>
      <datalist id="ns-wt-bases">{#each bases?.branches || [] as b (b)}<option value={b}></option>{/each}</datalist>
      {#if bases?.error}<span class="ns-wt-err"><Icon name="warning" size={13} /> {bases.error}</span>{/if}
    </div>
  {/if}
{/snippet}

<div class="newsession">
  <div class="ns-inner">
    <button class="pane-back" onclick={() => goto('/')} title="Back"><Icon name="arrow-left" /></button>
    <h1 class="ns-title">New session</h1>

    {#if folder}
      <div class="ns-group"><Icon name="folder" size={14} /> Goes into the folder <b>{folder.name}</b></div>
    {/if}
    {#if groupWith}
      <div class="ns-group"><Icon name="sessions" size={14} /> Joins the group <b>{groupName(groupWith)}</b></div>
    {/if}

    <Composer bind:this={composer} newSession node={machine} project={cwd} profile={hasProfiles ? profileId || 'default' : ''} {model} effort={compatible ? '' : effort} {mode} {provider} worktree={worktreeSpec} {ephemeral} {onLaunched} {groupWith} folder={folder?.id} {toolbar} {below} />

    <div class="ns-target">
      {#if projPath}<span class="mono" title={projPath}>{projPath}</span>{/if}
      {#if projBranch}<span class="sep">·</span><span class="ns-target-branch"><Icon name="git-branch" size={12} /> <span class="mono">{projBranch}</span></span>{/if}
      {#if projLive}<span class="sep">·</span><span>{projLive} session{projLive > 1 ? 's' : ''} running here</span>{/if}
    </div>

    {#if fableFallback}
      <div class="ns-quota" role="status">
        <Icon name="warning" size={14} />
        <span><b>{fableQuota?.label || 'Fable'}</b> weekly limit reached{fableQuota?.resetInMin != null
          ? ` — resets in ${fableQuota.resetInMin >= 60 ? Math.round(fableQuota.resetInMin / 60) + 'h' : fableQuota.resetInMin + 'm'}`
          : ''}. Defaulting to <b>Opus</b> so the session doesn't fail on its first turn.</span>
      </div>
    {/if}
    {#if watching}<div class="ns-watch"><Icon name="queued" size={14} /> session launched — opening on first event…</div>{/if}

    <section class="ns-section" aria-label="Recent projects">
      <div class="ns-label">Recent projects</div>
      <div class="ns-recent">
        {#each recentChips as [c, name, fav] (c)}
          {@const n = liveIn(c)}
          <button type="button" class="ns-pchip" class:sel={selected === c} aria-pressed={selected === c} title={c} onclick={() => pick(c)}>
            {@render folderChip(c)}<span class="ns-pchip-name">{name}</span>{#if fav}<Icon name="star" size={12} class="ns-pchip-star" />{/if}{#if n}<span class="ns-pchip-n">{n} live</span>{/if}
          </button>
        {/each}
        <button type="button" class="ns-pchip other" class:sel={selected === '__custom'} onclick={chooseFolder}>
          <Icon name="folder-open" size={14} /> Other folder…
        </button>
      </div>
    </section>

    {#if settings.promptLibrary?.length}
      <section class="ns-section" aria-label="Prompt library">
        <div class="ns-label">Prompt library <a class="ns-prompts-edit" href="/prompts" title="Manage the prompt library"><Icon name="pencil" size={12} /></a></div>
        <div class="ns-prompts">
          {#each settings.promptLibrary as p, i (i)}
            <button type="button" class="ns-prompt" title={p.text} onclick={() => composer?.fillText(p.text)}>
              <b><Icon name="comment" size={13} /> <span>{p.name}</span></b>
              <span class="ns-prompt-line">{String(p.text || '').trim().split('\n')[0]}</span>
            </button>
          {/each}
        </div>
      </section>
    {/if}
  </div>
</div>
