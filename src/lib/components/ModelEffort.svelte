<script>
  import { untrack } from 'svelte';
  import { MODE_OPTS, shortModel } from '#lib/format.js';
  import { getProviderOptions, getProfiles, getProfileModels } from '#lib/api.js';
  import { data, settings } from '#lib/state.svelte.js';
  import { DEFAULT_EFFORT, filterModelOpts } from '#lib/models.js';
  import { isCompatible, profileModelGroups } from '#lib/profiles.js';
  import { providerInfo, hiddenModelsFor } from '#lib/providers.js';
  import Icon from '#lib/components/Icon.svelte';
  // `provider`: whose options the pickers offer (/api/provider-options; none = the provider of
  // records that name none). `compact`: inline pills (under a chat box) instead of the modal form.
  // `onchange`: called on every change (the live switch of a session).
  // `showMode`: adds the launch permission mode picker. Absent from the live switch (its own chips).
  // `allowInherit`: an « inherit » option ('') first in each picker — session defaults (Settings),
  // where '' means « fall back to the agent's own config ».
  // `profile`: id of the connection profile the model is for ('' = the default one). On a
  // `compatible` profile the options are that server's models, and there is no effort to pick.
  // `modelOpts`/`effortList`: external lists ([[id, label]], [level]) that replace the provider's.
  // `node`: the machine the session runs (or is launched) on, multi-machine hub; null = this one.
  // Its models, efforts and profiles are that machine's.
  let { provider = null, node = null, profile = '', model = $bindable('opus'), effort = $bindable(DEFAULT_EFFORT), mode = $bindable('default'), compact = false, showMode = false, allowInherit = false, onchange = null, disabled = false, modelOpts = null, effortList = null, modelOptsLabel = null } = $props();
  const fire = () => onchange && onchange();

  const info = $derived(providerInfo(provider, data.providerList));
  const pid = $derived(info.id);
  // The provider's options, memoised per provider by getProviderOptions: no frozen list, a model
  // shipped by an update shows up on its own.
  let opts = $state(null);
  $effect(() => {
    const p = pid, n = node;
    if (modelOpts) return; // external lists given
    let alive = true;
    getProviderOptions(p, false, n).then((o) => { if (alive) opts = o; }).catch(() => {});
    return () => { alive = false; opts = null; };
  });

  // The current value always stays displayable, even when the lists are not loaded yet or do not
  // hold it (a session on a pinned version, a model hidden since): a bound <select> would lose it.
  // The profile object, from profiles.json (the id alone says nothing about its kind or models).
  let profiles = $state([]);
  $effect(() => {
    if (!profile) return;
    const n = node;
    let alive = true;
    getProfiles(n).then((r) => { if (alive) profiles = r.profiles || []; }).catch(() => {});
    return () => { alive = false; };
  });
  const prof = $derived(profile ? profiles.find((p) => p.id === profile) || null : null);
  const compatible = $derived(isCompatible(prof));
  // A compatible profile that names no models gets them from its server's /v1/models.
  let live = $state({ id: null, models: [], error: null });
  $effect(() => {
    const p = prof;
    if (!isCompatible(p) || p.models.length) return;
    let alive = true;
    getProfileModels(p.id, node)
      .then((r) => { if (alive) live = { id: p.id, models: r.models || [], error: r.error || null }; })
      .catch((e) => { if (alive) live = { id: p.id, models: [], error: e.message || 'failed' }; });
    return () => { alive = false; };
  });
  const profileModels = $derived(!compatible ? [] : prof.models.length ? prof.models : live.id === prof.id ? live.models : []);
  const profileNote = $derived(compatible && !prof.models.length && live.id === prof.id ? live.error : null);
  // An empty model on a compatible profile means "the first one the server offers": launching
  // without one would fall back to the CLI's own default, a Claude name the server does not know.
  $effect(() => {
    if (compatible && !model && profileModels.length) untrack(() => { model = profileModels[0].id; });
  });

  const optModels = $derived(opts?.models || []);
  const idOf = (m) => m.alias || m.name;
  const flatLabel = $derived(modelOptsLabel || `${info.label} models`);
  // Grouped when the engine groups them (Claude's families), else one flat group.
  const baseGroups = $derived(modelOpts
    ? [{ label: flatLabel, opts: modelOpts }]
    : opts?.modelGroups?.length ? opts.modelGroups
    : optModels.length ? [{ label: flatLabel, opts: optModels.map((m) => [idOf(m), m.label || idOf(m)]) }]
    : []);
  // Settings → Visible models (src/lib/models.js), applied here rather than on the server: the
  // options are memoised for the page's life, `settings` is reactive. `model` survives the filter.
  const hidden = $derived(hiddenModelsFor(pid, settings, data.providerList));
  const visibleGroups = $derived(baseGroups
    .map((g) => ({ ...g, opts: filterModelOpts(g.opts, hidden, model) }))
    .filter((g) => g.opts.length));
  const modelView = $derived.by(() => {
    if (compatible) return profileModelGroups(profileModels, model);
    const has = visibleGroups.some((g) => g.opts.some(([v]) => v === model));
    if (model && !has) return [{ label: '', opts: [[model, shortModel(model)]] }, ...visibleGroups];
    return visibleGroups;
  });
  // An agent that has listed no model yet (ACP before its first launch): its id is typed.
  const freeText = $derived(!modelOpts && !compatible && !!opts && !baseGroups.length);

  // Levels of the selected model, else the provider's list.
  const effortBase = $derived(effortList || optModels.find((m) => idOf(m) === model)?.thinking || opts?.thinkingLevels || []);
  const effortOpts = $derived(effort && !effortBase.includes(effort) ? [effort, ...effortBase] : effortBase);
  const showEffort = $derived(!compatible && effortOpts.length > 0);
  // The provider's launch modes, with the dashboard's labels for the ones it knows.
  const modeOpts = $derived.by(() => {
    const list = (opts?.modes || []).map((m) => [m.id, m.label && m.label !== m.id ? m.label : (MODE_OPTS.find(([v]) => v === m.id)?.[1] || m.id)]);
    return mode && !list.some(([v]) => v === mode) ? [[mode, MODE_OPTS.find(([v]) => v === mode)?.[1] || mode], ...list] : list;
  });
  const inheritLabel = $derived(`Inherit (${info.label} default)`);
</script>

{#if compact}
  <div class="me-inline">
    <span class="me-pill" title="Model">
      <span class="me-ico"><Icon name="model" size={14} /></span>
      {#if freeText}
        <input bind:value={model} onchange={fire} {disabled} placeholder="model (agent default)" title="No model list known yet: the agent's default is used, or type an id" />
      {:else}
        <select bind:value={model} onchange={fire} {disabled}>
          {#if allowInherit}<option value="">Inherit</option>{/if}
          {#each modelView as g}
            <optgroup label={g.label}>
              {#each g.opts as [v, l]}<option value={v}>{l}</option>{/each}
            </optgroup>
          {/each}
        </select>
      {/if}
    </span>
    {#if showEffort}
      <span class="me-pill" title="Reasoning effort">
        <span class="me-ico"><Icon name="effort" size={14} /></span>
        <select bind:value={effort} onchange={fire} {disabled}>
          {#if allowInherit}<option value="">Inherit</option>{/if}
          {#each effortOpts as v}<option value={v}>{v}</option>{/each}
        </select>
      </span>
    {/if}
    {#if profileNote}<span class="me-note" role="status" title="This profile lists no models, so they are read from its server"><Icon name="warning" size={13} /> {profileNote}</span>{/if}
    {#if showMode}
      <span class="me-pill" title="Permission mode at launch">
        <span class="me-ico"><Icon name="mode" size={14} /></span>
        <select bind:value={mode} onchange={fire} {disabled}>
          {#if allowInherit}<option value="">Inherit</option>{/if}
          {#each modeOpts as [v, l]}<option value={v}>{l}</option>{/each}
        </select>
      </span>
    {/if}
  </div>
{:else}
  <div class="lf-row">
    <div>
      <label class="lf-label">Model</label>
      {#if freeText}
        <input class="lf-input" bind:value={model} onchange={fire} {disabled} placeholder="model (agent default)" />
      {:else}
        <select class="lf-input" bind:value={model} onchange={fire} {disabled}>
          {#if allowInherit}<option value="">{inheritLabel}</option>{/if}
          {#each modelView as g}
            <optgroup label={g.label}>
              {#each g.opts as [v, l]}<option value={v}>{l}</option>{/each}
            </optgroup>
          {/each}
        </select>
      {/if}
    </div>
    {#if showEffort}
      <div>
        <label class="lf-label">Effort</label>
        <select class="lf-input" bind:value={effort} onchange={fire} {disabled}>
          {#if allowInherit}<option value="">Inherit</option>{/if}
          {#each effortOpts as v}<option value={v}>{v}</option>{/each}
        </select>
      </div>
    {/if}
  </div>
  {#if profileNote}<div class="me-note" role="status"><Icon name="warning" size={13} /> {profileNote}</div>{/if}
  {#if showMode}
    <div class="lf-mode">
      <label class="lf-label">Permission mode</label>
      <select class="lf-input" bind:value={mode} onchange={fire} {disabled}>
        {#if allowInherit}<option value="">{inheritLabel}</option>{/if}
        {#each modeOpts as [v, l]}<option value={v}>{l}</option>{/each}
      </select>
    </div>
  {/if}
{/if}
