<script>
  // The settings section of one extension (extension.json `contributes.settingsSection`): its
  // compiled ui/Settings.svelte, loaded like an extension page. Rendered by the Settings page inside
  // a card, where the settings classes (hint, check, cmd-row, save…) are offered to it.
  import { loadExtensionPage } from '#lib/extensions.svelte.js';

  let { ext } = $props();
  const url = $derived(ext.settingsModule);
  let Section = $state(null);
  let failed = $state('');

  // Reloads when the server compiled a new version (the URL carries the content key).
  $effect(() => {
    const u = url;
    Section = null;
    failed = '';
    if (!u) return;
    loadExtensionPage(u).then((c) => { if (u === url) Section = c; }).catch((e) => { failed = e.message || String(e); });
  });
</script>

{#if failed}
  <p class="hint ext-fail">Could not load the {ext.label} settings: {failed}</p>
{:else if Section}
  <Section />
{/if}

<style>
  .ext-fail { color: var(--danger); }
</style>
