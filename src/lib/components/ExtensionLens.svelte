<script>
  // A session lens of an extension (extension.json `contributes.lens`): its compiled ui/Lens.svelte,
  // loaded like an extension page, with the props every lens gets: { id, session, version, active }
  // (`session`: the session's detail, as the pane has it; `version` moves when its transcript grows).
  import { loadExtensionPage } from '#lib/extensions.svelte.js';

  let { ext, id, session, version, active } = $props();
  const url = $derived(ext.lensModule);
  let Lens = $state(null);
  let failed = $state('');

  $effect(() => {
    const u = url;
    Lens = null;
    failed = '';
    if (!u) return;
    loadExtensionPage(u).then((c) => { if (u === url) Lens = c; }).catch((e) => { failed = e.message || String(e); });
  });
</script>

{#if failed}
  <p class="ext-fail">Could not load the {ext.label} lens: {failed}</p>
{:else if Lens}
  <Lens {id} {session} {version} {active} />
{/if}

<style>
  .ext-fail { margin: 12vh auto 0; color: var(--danger); text-align: center; }
</style>
