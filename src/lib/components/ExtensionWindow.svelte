<script>
  // The floating window of an extension (extension.json `contributes.window`): its compiled
  // ui/Window.svelte, loaded like an extension page, with the props it was opened with (from a tool
  // chip, or from the extension's server through ctx.openWindow). Props of the component:
  // { props, onclose }. Gone with the extension: a window of an extension switched off closes.
  import { extensions, loadExtensionPage } from '#lib/extensions.svelte.js';

  let { id, props, onclose } = $props();
  const ext = $derived(extensions.list.find((e) => e.id === id));
  const url = $derived(ext?.active ? ext.windowModule : null);
  let Win = $state(null);

  $effect(() => {
    const u = url;
    Win = null;
    if (!u) { if (extensions.loaded) onclose(); return; }
    loadExtensionPage(u).then((c) => { if (u === url) Win = c; }).catch(() => onclose());
  });
</script>

{#if Win}<Win {props} {onclose} />{/if}
