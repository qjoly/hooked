<script>
  // The Machines page (/machines): the machines of this hub; /machines/workspaces: the Eclipse Che
  // workspaces, while `featureFlags.cheWorkspaces` is on.
  import { settings } from '@hooked/ext/ui';
  import Machines from './Machines.svelte';
  import Workspaces from './Workspaces.svelte';

  let { rest = '' } = $props();
  const che = $derived(settings.featureFlags?.cheWorkspaces === true);
  const tab = $derived(che && String(rest).startsWith('workspaces') ? 'workspaces' : 'machines');
</script>

{#if che}
  <nav class="tabs" aria-label="Machines">
    <a href="/machines" class:on={tab === 'machines'} aria-current={tab === 'machines' ? 'page' : undefined}>Machines</a>
    <a href="/machines/workspaces" class:on={tab === 'workspaces'} aria-current={tab === 'workspaces' ? 'page' : undefined}>Workspaces</a>
  </nav>
{/if}
{#if tab === 'workspaces'}<Workspaces />{:else}<Machines />{/if}

<style>
  .tabs { display: flex; gap: var(--space-6); padding: var(--space-14) var(--space-24) 0; }
  .tabs a { padding: var(--space-6) var(--space-12); border-radius: var(--radius-pill); color: var(--muted); text-decoration: none; font-weight: 600; font-size: var(--t-ui); border: 1px solid transparent; }
  .tabs a.on { color: var(--text); border-color: var(--border); background: var(--bg2); }
</style>
