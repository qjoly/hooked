<script>
  // The page of a module (modules/index.js), or a notice while that module is switched off or its
  // feature flag (manifest `flag`) is off.
  import { settings } from '#lib/state.svelte.js';
  import { MODULES, moduleOn } from '#modules/index.js';
  import { flagOn } from '#lib/featureFlags.js';
  import Icon from './Icon.svelte';

  let { id, children } = $props();
  const mod = $derived(MODULES.find((m) => m.id === id));
  const on = $derived(moduleOn(settings, id));
  const flagged = $derived(!!mod?.flag && !flagOn(settings, mod.flag));
</script>

{#if on && !flagged}
  {@render children?.()}
{:else}
  <section class="module-off">
    <Icon name={mod?.icon || 'package'} size={22} />
    <h2>{mod?.label || id} is off</h2>
    <p>{mod?.description}</p>
    {#if flagged}
      <p><a href="/settings#pset-flags">Turn on the {mod.flag} feature flag in Settings → Feature flags</a></p>
    {:else}
      <p><a href="/settings#pset-modules">Turn it on in Settings → Modules</a></p>
    {/if}
  </section>
{/if}

<style>
  .module-off { margin: 12vh auto 0; max-width: 460px; text-align: center; color: var(--muted); display: flex; flex-direction: column; align-items: center; gap: var(--space-6); }
  .module-off h2 { margin: var(--space-6) 0 0; color: var(--text); font-size: var(--t-title, 18px); }
  .module-off p { margin: 0; line-height: 1.5; }
  .module-off a { color: var(--accent); }
</style>
