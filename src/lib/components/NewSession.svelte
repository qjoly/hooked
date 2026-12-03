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
  import { DEFAULT_EFFORT, defaultModelForQuota, isFableModel, isQuotaExhausted } from '#lib/models.js';
  import { knownProjects } from '#lib/projects.js';
  import { multiProvider, effectiveProvider, enabledProviderIds, providerInfo, providerEngine, can } from '#lib/providers.js';
  import { isCompatible } from '#lib/profiles.js';

  // Machine (multi-machine hub): where the session is launched. The selector only shows once the hub
  // has a machine (GET /api/hub/nodes answers 404 while the hub module is off). Another machine's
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
  function pickMachine(id) {
    if (id === machine) return;
    machine = id;
    // Another machine: its projects, profiles and defaults. Re-derive everything from them.
    selected = null; search = ''; customCwd = '';
    picked = false; pickedProvider = false; profileTouched = false; profileId = '';
    worktree = false;
  }

  const projs = $derived(knownProjects(data.sessions.filter((s) => (s.node || null) === machine), cfg.favoriteProjects || []));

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
  // Défauts provisoires, remplacés par ceux des Réglages hooked (settings) puis, à défaut, ceux
  // de ~/.claude (config Claude Code). L'utilisateur peut ensuite les changer à la main.
  let model = $state('opus');
  let effort = $state(DEFAULT_EFFORT);
  let mode = $state('default'); // mode de permission au lancement (claude --permission-mode)
  // Agent provider (any provider of the settings, cf. #lib/providers.js): starts on the settings'
  // default provider, and is pinned to the only one when a single provider is enabled (the picker
  // is hidden then).
  // Claude-engine providers are offered only when Claude can run somewhere: the main account is
  // signed in (or not known yet), or a profile has an account of its own or is a server (LM Studio).
  // Another machine's account is its own business: its providers are offered as it reports them.
  let profiles = $state([]);
  const claudeUsable = $derived(!!machine || account.loggedIn !== false || profiles.some((p) => p.hasAccount || isCompatible(p)));
  const launchable = $derived(claudeUsable ? provs : Object.fromEntries(
    Object.entries(provs || {}).map(([id, on]) => [id, !!on && providerEngine(id, provList) !== 'claude']),
  ));
  let provider = $state(untrack(() => effectiveProvider(launchable, settings.defaultProvider || 'claude')));
  const showProviderPicker = $derived(multiProvider(launchable));
  const providerIds = $derived(enabledProviderIds(launchable, provList));
  // Until a provider is picked by hand, the form follows the settings' default provider: the
  // settings can arrive after the form opens (a page load on /new), and until then the default
  // reads 'claude'. Once picked, the choice only moves when that provider gets switched off.
  let pickedProvider = false;
  $effect(() => {
    const p = launchable;
    const wanted = cfg.defaultProvider;
    untrack(() => {
      if (!pickedProvider || !p[provider]) provider = effectiveProvider(p, wanted || provider);
    });
  });
  const pinfo = $derived(providerInfo(provider, provList));
  // Claude runs on the built-in path (its pickers come from the binary's capabilities); every other
  // engine takes its options from /api/provider-options.
  const isClaude = $derived(providerEngine(provider, provList) === 'claude');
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
      model = defaultModelForQuota(cfg.defaultModel || claudeDefaults?.model || 'opus', fableQuota);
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
    const pid = profileId, n = machine;
    let alive = true;
    getUsage(pid || undefined, n).then((u) => { if (alive) fableQuota = u?.account?.fable ?? null; }).catch(() => {});
    return () => { alive = false; };
  });
  // The configured default (hooked settings, else ~/.claude) BEFORE the fallback — it is the one
  // the warning names, and whether it is a Fable model decides if that warning shows at all.
  const wantedModel = $derived(cfg.defaultModel || claudeDefaults?.model || 'opus');
  const fableFallback = $derived(isFableModel(wantedModel) && isQuotaExhausted(fableQuota));

  // Tant que l'utilisateur n'a pas touché aux sélecteurs, on (re)dérive les valeurs depuis
  // settings + claudeDefaults (deps lues AVANT la garde, cf. règle réactivité Svelte 5).
  let picked = false;
  $effect(() => {
    const sm = cfg.defaultModel, se = cfg.defaultEffort, smo = cfg.defaultMode;
    const d = claudeDefaults;
    const q = fableQuota;
    if (picked || !isClaude) return; // another engine: its own options decide
    untrack(() => {
      // The fallback applies to the DEFAULT only: picking Fable by hand stays possible (the quota
      // we read can be minutes old — Claude Code's cache is the fallback source — and the user may
      // know better than we do).
      model = defaultModelForQuota(sm || d?.model || 'opus', q);
      effort = se || d?.effort || DEFAULT_EFFORT;
      mode = smo || d?.mode || 'default';
    });
  });

  const hits = $derived.by(() => {
    const q = search.toLowerCase().trim();
    return projs.filter(([c, name]) => !q || (name + ' ' + c).toLowerCase().includes(q));
  });
  // sélection par défaut : 1er projet (ou __custom si aucun) ; recale si le filtre l'a fait sortir.
  $effect(() => {
    if (selected === null) {
      const preset = page.url.searchParams.get('project');
      if (preset && !projs.some(([c]) => c === preset)) { customCwd = preset; selected = '__custom'; }
      else if (preset) selected = preset;
      else selected = projs.length ? projs[0][0] : '__default';
    }
    if (selected !== '__custom' && selected !== '__default' && !hits.some(([c]) => c === selected)) selected = hits.length ? hits[0][0] : '__default';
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
    ...(providerEngine(provider, provList) === 'pi' ? (cfg.hiddenPiModels || []) : []),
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
    const p = provider, n = machine;
    if (isClaude) return;
    const forKey = (n || '') + ' ' + p;
    if (!piOpts || piOptsFor !== forKey) {
      piOptsFor = forKey;
      piOpts = null;
      getProviderOptions(p, false, n).then((o) => { if (piOptsFor === forKey) piOpts = o; }).catch(() => {});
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
    selected = '__custom';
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

<div class="newsession">
  <div class="ns-inner">
    <button class="pane-back" onclick={() => goto('/')} title="Back"><Icon name="arrow-left" /></button>
    <h1 class="ns-title"><Icon name="hook" size={28} /> New session</h1>
    <p class="ns-sub">Launches a {pinfo.label} session driven by hooked{pinfo.description ? ' — ' + pinfo.description : '.'}</p>

    {#if groupWith}
      <div class="ns-group"><Icon name="sessions" size={14} /> Joins the group <b>{groupName(groupWith)}</b></div>
    {/if}
    {#if settings.promptLibrary?.length}
      <div class="ns-prompts" aria-label="Prompt library">
        {#each settings.promptLibrary as p, i (i)}
          <button class="me-pill ns-prompt" title={p.text} onclick={() => composer?.fillText(p.text)}>
            <span class="me-ico"><Icon name="comment" size={13} /></span> {p.name}
          </button>
        {/each}
        <a class="ns-prompts-edit" href="/prompts" title="Manage the prompt library"><Icon name="pencil" size={13} /></a>
      </div>
    {/if}
    {#if machines.length || cheOn}
      <div class="ns-machines" role="radiogroup" aria-label="Machine">
        <span class="ns-machines-lbl"><Icon name="monitor" size={13} /> Machine</span>
        {#each machines as m (m.id ?? '')}
          <button type="button" class="me-pill ns-prov-btn" class:on={machine === m.id} role="radio" aria-checked={machine === m.id}
                  onclick={() => pickMachine(m.id)} title={m.id ? `Launch on the machine ${m.label}` : 'Launch on this machine'}>{m.label}</button>
        {/each}
        {#if cheOn}
          <a class="me-pill ns-prov-btn" href="/machines/workspaces?new=1" title="Launch in a fresh Eclipse Che workspace (repository, branch, prompt)"><Icon name="package" size={12} /> Che workspace…</a>
        {/if}
      </div>
    {/if}
    <Composer bind:this={composer} newSession node={machine} project={cwd} profile={isClaude ? profileId : ""} {model} effort={compatible ? '' : effort} {mode} {provider} worktree={worktreeSpec} {ephemeral} {onLaunched} {groupWith} />

    {#if fableFallback}
      <div class="ns-quota" role="status">
        <Icon name="warning" size={14} />
        <span><b>{fableQuota?.label || 'Fable'}</b> weekly limit reached{fableQuota?.resetInMin != null
          ? ` — resets in ${fableQuota.resetInMin >= 60 ? Math.round(fableQuota.resetInMin / 60) + 'h' : fableQuota.resetInMin + 'm'}`
          : ''}. Defaulting to <b>Opus</b> so the session doesn't fail on its first turn.</span>
      </div>
    {/if}

    <div class="ns-grid">
      <div class="ns-col">
        <label class="lf-label">Project</label>
        <input type="search" class="lf-input" placeholder="Search a project…" bind:value={search} />
        <div class="lf-picklist" role="listbox" aria-label="Projects">
          <div class="lf-pick" class:sel={selected === '__default'} tabindex="0" role="option" aria-selected={selected === '__default'}
               onclick={() => (selected = '__default')}
               onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selected = '__default'; } }}>
            <span class="lf-chip" style="background:var(--accent-soft)"><Icon name="folder" size={15} color="var(--accent)" /></span>
            <span class="lf-pick-main"><span class="pn">Default folder</span><span class="pp">{claudeDefaults?.workspace || 'set in Settings → Default folder'}</span></span>
          </div>
          {#if hits.length}
            {#each hits as [c, name, fav]}
              {@const [hc, hbg] = hue(c)}
              <div class="lf-pick" class:sel={selected === c} tabindex="0" role="option" aria-selected={selected === c}
                   onclick={() => (selected = c)}
                   onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selected = c; } }}>
                <span class="lf-chip" style="background:{hbg}"><Icon name="folder" size={15} color={hc} /></span>
                <span class="lf-pick-main"><span class="pn">{name}</span><span class="pp">{c}</span></span>
                {#if !machine}<button class="lf-star" class:on={fav} aria-pressed={fav}
                        title={fav ? 'Remove from favorites' : 'Add to favorites'}
                        aria-label={fav ? 'Remove from favorites' : 'Add to favorites'}
                        onclick={(e) => { e.stopPropagation(); toggleFavorite(c); }}><Icon name="star" size={14} /></button>{/if}
              </div>
            {/each}
          {:else}
            <div class="lf-empty">No project yet: use the default folder, or "Other folder…"</div>
          {/if}
          <div class="lf-pick custom" class:sel={selected === '__custom'} tabindex="0" role="option" aria-selected={selected === '__custom'}
               onclick={chooseFolder}
               onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); chooseFolder(); } }}><span class="lf-chip" style="background:var(--accent-soft)"><Icon name="folder-open" size={15} color="var(--accent)" /></span> Other folder…</div>
        </div>
        {#if selected === '__custom'}
          <div class="ns-custom-row">
            <input class="lf-input ns-custom" placeholder="/path/to/the/project" bind:value={customCwd} />
            {#if !machine}<button class="ns-browse" onclick={chooseFolder} title="Browse the folders of the machine that runs hooked">
              <Icon name="folder-open" size={14} /> Browse…
            </button>{/if}
          </div>
        {/if}
      </div>

      <div class="ns-col ns-options">
        <div class="lf-label">Options</div>
        {#if showProviderPicker}
        <div class="ns-provider" role="radiogroup" aria-label="Agent provider">
          {#each providerIds as pid (pid)}
            {@const info = providerInfo(pid, provList)}
            <button type="button" class="me-pill ns-prov-btn" class:on={provider === pid} role="radio" aria-checked={provider === pid}
                    style={info.color ? `--prov:${info.color}` : ''} class:colored={!!info.color}
                    onclick={() => { pickedProvider = true; provider = pid; }} title={info.description || info.label}>{info.label}</button>
          {/each}
        </div>
        {/if}
        {#if !isClaude}
          {#if piOpts}
            <div class="ns-pi-opts">
              {#if piVisibleModels.length}
                <select class="lf-input" bind:value={model} title="Model ({pinfo.label} catalog)">
                  {#each piVisibleModels as id (id)}<option value={id}>{modelLabel(id)}</option>{/each}
                </select>
              {:else}
                <input class="lf-input" bind:value={model} placeholder="model (agent default)" title="No model list known yet: the agent's default is used, or type an id" />
              {/if}
              {#if piThinking.length}
                <select class="lf-input" bind:value={effort} title="Thinking / effort level (supported by this model)">
                  {#each piThinking as t (t)}<option value={t}>{t}</option>{/each}
                </select>
              {/if}
              {#if (piOpts.modes || []).length}
                <select class="lf-input" bind:value={mode} title="Mode">
                  {#each piOpts.modes as m (m.id)}<option value={m.id}>{m.label}</option>{/each}
                </select>
              {/if}
            </div>
            {#if piOpts.error}<div class="ns-wt-err"><Icon name="warning" size={13} /> {piOpts.error}</div>{/if}
          {:else}
            <div class="ns-pi-loading">loading {pinfo.label} options…</div>
          {/if}
        {:else}
          {#if profiles.length > 1}
            <span class="me-pill" title="Where this session sends its requests (profiles.json)">
              <span class="me-ico"><Icon name="link" size={14} /></span>
              <select bind:value={profileId} onchange={(e) => pickProfile(e.currentTarget.value)} aria-label="Connection profile">
                {#each profiles as p (p.id)}<option value={p.implicit ? '' : p.id}>{p.label}</option>{/each}
              </select>
            </span>
          {/if}
          <ModelEffort compact showMode node={machine} profile={profileId} bind:model bind:effort bind:mode onchange={() => (picked = true)} />
        {/if}
        {#if can(provider, 'worktree', provList)}
        <label class="me-pill ns-worktree" title="Create a git worktree on a new branch and launch the session in it">
          <input type="checkbox" bind:checked={worktree} />
          <span class="me-ico"><Icon name="git-branch" size={14} /></span> worktree
        </label>
        {/if}
        {#if worktree && can(provider, 'worktree', provList)}
          <div class="ns-wt-row">
            <label class="ns-wt-field">from
              <input class="lf-input" list="ns-wt-bases" bind:value={wtBase} spellcheck="false"
                     placeholder={bases?.defaultBase || 'default branch'} />
            </label>
            <label class="ns-wt-field">branch
              <input class="lf-input" bind:value={wtBranch} spellcheck="false"
                     placeholder={cfg.worktrees?.autoName === false ? 'hooked/<random hex>' : 'named from the prompt'} />
            </label>
            <datalist id="ns-wt-bases">{#each bases?.branches || [] as b (b)}<option value={b}></option>{/each}</datalist>
          </div>
          {#if bases?.error}<div class="ns-wt-err"><Icon name="warning" size={13} /> {bases.error}</div>{/if}
        {/if}
        {#if can(provider, 'ephemeral', provList)}
        <label class="me-pill ns-worktree" title="{pinfo.label} archives the session once the task is done, when it is confident nothing is left to check">
          <input type="checkbox" bind:checked={ephemeral} />
          <span class="me-ico"><Icon name="archive" size={14} /></span> ephemeral
        </label>
        {/if}
      </div>
    </div>
    {#if watching}<div class="ns-watch"><Icon name="queued" size={14} /> session launched — opening on first event…</div>{/if}
  </div>
</div>

<style>
  /* Machine selector (multi-machine hub), same pills as the provider picker. */
  .ns-machines { display: flex; align-items: center; gap: var(--space-6); flex-wrap: wrap; margin: 0 var(--space-4) var(--space-10); }
  a.ns-prov-btn { text-decoration: none; display: inline-flex; align-items: center; gap: var(--space-4); }
  .ns-machines-lbl { display: inline-flex; align-items: center; gap: var(--space-4); font-size: var(--t-ui); color: var(--muted); margin-right: var(--space-2); }
</style>
