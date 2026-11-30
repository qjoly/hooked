<script>
  // The machine a session runs on, for a session of another hooked (multi-machine hub). Renders
  // nothing for a local session. Drawn like the provider badge (mono, bordered, lowercase).
  import Icon from '#lib/components/Icon.svelte';
  import { isRemote, machineLabel } from '#lib/remote.js';

  let { session } = $props();
</script>

{#if isRemote(session)}
  <span class="mbadge" title="Runs on the machine {machineLabel(session)}"><Icon name="monitor" size={9} />{machineLabel(session)}</span>
{/if}

<style>
  .mbadge {
    display: inline-flex; align-items: center; gap: var(--space-3); flex: 0 0 auto; max-width: 9em;
    font-family: var(--mono); font-size: 9px; line-height: 1; color: var(--info, var(--muted));
    border: 1px solid var(--info, var(--border)); border-radius: var(--radius-4); padding: var(--space-2) var(--space-3); margin: 0 var(--space-2);
    text-transform: lowercase; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; vertical-align: 1px;
  }
</style>
