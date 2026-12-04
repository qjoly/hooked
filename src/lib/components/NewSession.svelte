<script>
  import { onMount, untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { data, ui, settings, updateSettings, groupName, account, openModal } from '#lib/state.svelte.js';
  import { getDefaults, getUsage, getWorktreeBases, getProviderOptions, getProfiles } from '#lib/api.js';
  import Composer from './Composer.svelte';
  import ModelEffort from './ModelEffort.svelte';
  import Icon from '#lib/components/Icon.svelte';
  import { defaultModelForQuota, isFableModel, isQuotaExhausted } from '#lib/models.js';
  import { knownProjects } from '#lib/projects.js';
  import { MODE_OPTS, modeMeta, shortModel, isActiveSession } from '#lib/format.js';
  import { multiProvider, effectiveProvider, enabledProviderIds, providerInfo, providerEngine, can } from '#lib/providers.js';
  import { isCompatible } from '#lib/profiles.js';

  const projs = $derived(knownProjects(data.sessions, settings.favoriteProjects || []));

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
    const cur = settings.favoriteProjects || [];
    const next = cur.includes(cwd) ? cur.filter((p) => p !== cwd) : [...cur, cwd];
    settings.favoriteProjects = next;
    updateSettings({ favoriteProjects: next });
  }

  let composer = $state(null);
  let search = $state('');
  let selected = $state(null);
  let customCwd = $state('');
  // Défauts provisoires, remplacés par ceux des Réglages hooked (settings) puis, à défaut, ceux
  // de ~/.claude (config Claude Code). L'utilisateur peut ensuite les changer à la main.
  let model = $state('opus');
  let effort = $state('high');
  let mode = $state('default'); // mode de permission au lancement (claude --permission-mode)
  // Agent provider (any provider of the settings, cf. #lib/providers.js): starts on the settings'
  // default provider, and is pinned to the only one when a single provider is enabled (the picker
  // is hidden then).
  // Claude-engine providers are offered only when Claude can run somewhere: the main account is
  // signed in (or not known yet), or a profile has an account of its own or is a server (LM Studio).
  let profiles = $state([]);
  const claudeUsable = $derived(account.loggedIn !== false || profiles.some((p) => p.hasAccount || isCompatible(p)));
  const launchable = $derived(claudeUsable ? data.providers : Object.fromEntries(
    Object.entries(data.providers || {}).map(([id, on]) => [id, !!on && providerEngine(id, data.providerList) !== 'claude']),
  ));
  let provider = $state(untrack(() => effectiveProvider(launchable, settings.defaultProvider || 'claude')));
  const showProviderPicker = $derived(multiProvider(launchable));
  const providerIds = $derived(enabledProviderIds(launchable, data.providerList));
  // Until a provider is picked by hand, the form follows the settings' default provider: the
  // settings can arrive after the form opens (a page load on /new), and until then the default
  // reads 'claude'. Once picked, the choice only moves when that provider gets switched off.
  let pickedProvider = false;
  $effect(() => {
    const p = launchable;
    const wanted = settings.defaultProvider;
    untrack(() => {
      if (!pickedProvider || !p[provider]) provider = effectiveProvider(p, wanted || provider);
    });
  });
  const pinfo = $derived(providerInfo(provider, data.providerList));
  // Claude runs on the built-in path (its pickers come from the binary's capabilities); every other
  // engine takes its options from /api/provider-options.
  const isClaude = $derived(providerEngine(provider, data.providerList) === 'claude');
  let piOpts = $state(null);
  let piOptsFor = null;
  let worktree = $state(false);
  let wtBase = $state('');
  let wtBranch = $state('');
  let bases = $state(null);
  let ephemeral = $state(false);

  // Défauts de la config Claude Code (~/.claude), chargés au montage. Les défauts hooked (settings)
  // les surchargent quand ils sont définis (non vides).
  let claudeDefaults = $state(null);
  onMount(async () => { try { claudeDefaults = await getDefaults(); } catch (_) {} });

  // Connection profiles (profiles.json): where the session sends its requests. The picker only
  // shows when there is a choice, i.e. beyond the implicit default profile.
  let profileId = $state('');
  onMount(async () => { try { profiles = (await getProfiles()).profiles || []; } catch (_) {} });
  // The account chosen as the default (account menu → "Use for new sessions") starts selected, until
  // the user picks one themselves. It has to still exist and have an account of its own: a removed
  // one falls back to the main account. Reactive because the settings can arrive after this page
  // mounts, on a direct load.
  let profileTouched = false;
  $effect(() => {
    const d = settings.defaultProfile, list = profiles; // tracked before the guard (Svelte 5 trap)
    if (profileTouched || !list.length) return;
    untrack(() => { profileId = d && list.some((p) => p.id === d && p.hasAccount) ? d : ''; });
  });
  const profile = $derived(profiles.find((p) => p.id === profileId) || null);
  const compatible = $derived(isCompatible(profile));
  function pickProfile(id) {
    profileTouched = true;
    if (isCompatible(profiles.find((p) => p.id === id))) {
      // The model of another server: empty until ModelEffort fills in the first one it offers. The
      // defaults below are Claude names and would not mean anything there.
      picked = true;
      model = '';
    } else {
      picked = false;
      model = defaultModelForQuota(settings.defaultModel || claudeDefaults?.model || 'opus', fableQuota);
    }
  }

  // Fable's own weekly quota (same source as the TopBar gauges). It says nothing about the 5h / 7d
  // buckets: it is a limit SCOPED to the model, and once it is full, launching on Fable does not
  // degrade gracefully — the session errors out on its first turn. Hence the fallback of the
  // DEFAULT model to "Opus (default)" (cf. defaultModelForQuota).
  let fableQuota = $state(null);
  // Of the account the session is about to run on: another profile's account has its own quota,
  // and a server with no account (LM Studio…) has none.
  $effect(() => {
    ui.tick; // dependency: re-fetch on every live tick — the quota can free up (weekly reset)
    const pid = profileId;
    let alive = true;
    getUsage(pid || undefined).then((u) => { if (alive) fableQuota = u?.account?.fable ?? null; }).catch(() => {});
    return () => { alive = false; };
  });
  // The configured default (hooked settings, else ~/.claude) BEFORE the fallback — it is the one
  // the warning names, and whether it is a Fable model decides if that warning shows at all.
  const wantedModel = $derived(settings.defaultModel || claudeDefaults?.model || 'opus');
  const fableFallback = $derived(isFableModel(wantedModel) && isQuotaExhausted(fableQuota));

  // Tant que l'utilisateur n'a pas touché aux sélecteurs, on (re)dérive les valeurs depuis
  // settings + claudeDefaults (deps lues AVANT la garde, cf. règle réactivité Svelte 5).
  let picked = false;
  $effect(() => {
    const sm = settings.defaultModel, se = settings.defaultEffort, smo = settings.defaultMode;
    const d = claudeDefaults;
    const q = fableQuota;
    if (picked || !isClaude) return; // another engine: its own options decide
    untrack(() => {
      // The fallback applies to the DEFAULT only: picking Fable by hand stays possible (the quota
      // we read can be minutes old — Claude Code's cache is the fallback source — and the user may
      // know better than we do).
      model = defaultModelForQuota(sm || d?.model || 'opus', q);
      effort = se || d?.effort || 'high';
      mode = smo || d?.mode || 'default';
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
    for (const s of data.sessions) {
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

  // Chip labels
  const modeOpts = $derived(isClaude ? MODE_OPTS.map(([v]) => [v, modeMeta(v).label]) : (piOpts?.modes || []).map((m) => [m.id, m.label]));
  // The chip shows the short name ("Normal" of "Normal — ask before command"), the menu the full one.
  const modeText = $derived(String(modeOpts.find(([v]) => v === mode)?.[1] || modeMeta(mode).label).split(/\s+[—–-]\s+/)[0]);
  const profileLabel = $derived(profileId ? profiles.find((p) => p.id === profileId)?.label || '' : '');
  const modelText = $derived.by(() => {
    const m = isClaude ? (model ? shortModel(model) : 'model') : (model ? shortModel(bareId(modelLabel(model))) : 'agent default');
    const e = isClaude ? (compatible ? '' : effort) : (piThinking.length ? effort : '');
    return m + (e ? ' · ' + e : '');
  });

  // '' = no folder: the server runs the session in the default folder (cf. workspaceDir).
  const cwd = $derived(selected === '__custom' ? customCwd.trim() : selected === '__default' ? '' : selected);

  // Non-Claude provider: its options (models of its catalog, thinking / effort levels, modes)
  // come from /api/provider-options, and model / effort / mode are re-seeded on a switch.
  // Levels supported by the selected model, else the provider's list.
  const piThinking = $derived(
    (piOpts && piOpts.models || []).find((m) => (m.alias || m.name) === model)?.thinking
    || (piOpts && piOpts.thinkingLevels) || [],
  );
  // Visible models: the same hide list as the Claude pickers (Settings → Visible models) — the pi
  // catalogue list for pi-engine providers, plus the provider's own `hiddenModels`. The current
  // model always survives the filter (a bound <select> would lose its value otherwise).
  const hiddenForProvider = $derived([
    ...(providerEngine(provider, data.providerList) === 'pi' ? (settings.hiddenPiModels || []) : []),
    ...(pinfo.hiddenModels || []),
  ]);
  const bareId = (id) => (String(id).includes('/') ? String(id).slice(String(id).indexOf('/') + 1) : id);
  const piVisibleModels = $derived(
    (piOpts?.models || [])
      .map((m) => m.alias || m.name)
      .filter((id) => id === model || !(hiddenForProvider.includes(id) || hiddenForProvider.includes(bareId(id)))),
  );
  const modelLabel = (id) => (piOpts?.models || []).find((m) => (m.alias || m.name) === id)?.label || id;
  $effect(() => {
    const p = provider;
    if (isClaude) return;
    if (!piOpts || piOptsFor !== p) {
      piOptsFor = p;
      piOpts = null;
      getProviderOptions(p).then((o) => { if (piOptsFor === p) piOpts = o; }).catch(() => {});
      return;
    }
    untrack(() => {
      const all = (piOpts.models || []).map((m) => m.alias || m.name);
      // The default never lands on a hidden model: the provider's default when visible, else the
      // first visible one. A model already picked stays as it is.
      const pool = piVisibleModels.length ? piVisibleModels : all;
      if (!all.includes(model)) model = pool.includes(piOpts.activeModel) ? piOpts.activeModel : (pool[0] || '');
      if (piThinking.length && !piThinking.includes(effort)) {
        effort = piOpts.defaultEffort && piThinking.includes(piOpts.defaultEffort) ? piOpts.defaultEffort : (piThinking.includes('high') ? 'high' : piThinking[0]);
      }
      if (!piThinking.length) effort = '';
      const modes = piOpts.modes || [];
      if (modes.length && !modes.some((m) => m.id === mode)) mode = modes[0].id;
    });
  });

  $effect(() => {
    const dir = cwd, on = worktree;
    untrack(() => { bases = null; wtBase = ''; });
    if (!on || !dir || !dir.startsWith('/')) return;
    let stale = false;
    getWorktreeBases(dir)
      .then((b) => { if (!stale) bases = b; })
      .catch(() => { if (!stale) bases = { error: 'not a git repository' }; });
    return () => { stale = true; };
  });
  const worktreeSpec = $derived(worktree ? { base: wtBase.trim() || undefined, branch: wtBranch.trim() || undefined } : false);
  // `?group=<id>` (a group's « + ») : the new session joins that group.
  const groupWith = $derived(page.url.searchParams.get('group') || null);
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
    openModal('folderPicker', { start: customCwd.trim() || claudeDefaults?.workspace || '', title: 'Select a project folder', onPick: (dir) => { customCwd = dir; } });
  }

  // après lancement : on guette l'apparition de la session neuve (cwd + activité postérieure)
  // pour l'ouvrir directement, comme dans une vraie interface de chat.
  let launchAt = 0;
  let launchCwd = null;
  let watching = $state(false);
  function onLaunched(dir) { launchAt = Date.now(); launchCwd = dir; watching = true; }
  $effect(() => {
    if (!watching) return;
    ui.tick;
    untrack(() => {
      const fresh = data.sessions
        .filter((s) => s.project === launchCwd && s.lastActivity && Date.parse(s.lastActivity) >= launchAt - 2000)
        .sort((a, b) => String(b.lastActivity).localeCompare(String(a.lastActivity)))[0];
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
    <button class="lf-star" class:on={fav} aria-pressed={fav}
            title={fav ? 'Unpin (remove from favorites)' : 'Pin (add to favorites)'}
            aria-label={fav ? 'Unpin' : 'Pin'}
            onclick={(e) => { e.stopPropagation(); toggleFavorite(c); }}><Icon name="star" size={14} /></button>
  </div>
{/snippet}

{#snippet toolbar()}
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
        {#each providerIds as pid (pid)}<option value={pid}>{providerInfo(pid, data.providerList).label}</option>{/each}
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
        {#if !isClaude}
          {#if piOpts}
            <label class="ns-pop-field"><span>Model</span>
              {#if piVisibleModels.length}
                <select class="lf-input" bind:value={model} title="Model ({pinfo.label} catalog)">
                  {#each piVisibleModels as id (id)}<option value={id}>{modelLabel(id)}</option>{/each}
                </select>
              {:else}
                <input class="lf-input" bind:value={model} placeholder="model (agent default)" title="No model list known yet: the agent's default is used, or type an id" />
              {/if}
            </label>
            {#if piThinking.length}
              <label class="ns-pop-field"><span>Effort</span>
                <select class="lf-input" bind:value={effort} title="Thinking / effort level (supported by this model)">
                  {#each piThinking as t (t)}<option value={t}>{t}</option>{/each}
                </select>
              </label>
            {/if}
            {#if piOpts.error}<div class="ns-wt-err"><Icon name="warning" size={13} /> {piOpts.error}</div>{/if}
          {:else}
            <div class="ns-pi-loading">loading {pinfo.label} options…</div>
          {/if}
        {:else}
          {#if profiles.length > 1}
            <label class="ns-pop-field" title="Where this session sends its requests (profiles.json)"><span>Account</span>
              <select class="lf-input" bind:value={profileId} onchange={(e) => pickProfile(e.currentTarget.value)} aria-label="Connection profile">
                {#each profiles as p (p.id)}<option value={p.implicit ? '' : p.id}>{p.label}</option>{/each}
              </select>
            </label>
          {/if}
          <ModelEffort compact profile={profileId} bind:model bind:effort onchange={() => (picked = true)} />
        {/if}
      </div>
    {/if}
  </span>

  <!-- Permission mode -->
  {#if modeOpts.length}
    <label class="ns-chip" title="Permission mode at launch">
      <Icon name="lock" size={14} /><span class="ns-chip-txt">{modeText}</span><Icon name="chevron-down" size={13} class="ns-caret" />
      <select class="ns-chip-sel" aria-label="Permission mode" bind:value={mode} onchange={() => { if (isClaude) picked = true; }}>
        {#each modeOpts as [v, l] (v)}<option value={v}>{l}</option>{/each}
      </select>
    </label>
  {/if}

  <!-- Toggles -->
  {#if can(provider, 'worktree', data.providerList)}
    <button type="button" class="ns-chip ns-toggle" class:on={worktree} aria-pressed={worktree}
            title="Create a git worktree on a new branch and launch the session in it" onclick={() => (worktree = !worktree)}>
      <Icon name="git-branch" size={14} /><span class="ns-chip-txt">worktree</span>
    </button>
  {/if}
  {#if can(provider, 'ephemeral', data.providerList)}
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
      <button class="ns-browse" onclick={chooseFolder} title="Browse the folders of the machine that runs hooked">Browse…</button>
    </div>
  {/if}
  {#if worktree && can(provider, 'worktree', data.providerList)}
    <div class="ns-sub-row">
      <Icon name="git-branch" size={14} />
      <label class="ns-wt-field">from
        <input class="lf-input" list="ns-wt-bases" bind:value={wtBase} spellcheck="false"
               placeholder={bases?.defaultBase || 'default branch'} />
      </label>
      <label class="ns-wt-field">branch
        <input class="lf-input" bind:value={wtBranch} spellcheck="false"
               placeholder={settings.worktrees?.autoName === false ? 'hooked/<random hex>' : 'named from the prompt'} />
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

    {#if groupWith}
      <div class="ns-group"><Icon name="sessions" size={14} /> Joins the group <b>{groupName(groupWith)}</b></div>
    {/if}

    <Composer bind:this={composer} newSession project={cwd} profile={isClaude ? profileId : ""} {model} effort={compatible ? '' : effort} {mode} {provider} worktree={worktreeSpec} {ephemeral} {onLaunched} {groupWith} {toolbar} {below} />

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
