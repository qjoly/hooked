<script>
  import Lightbox from './Lightbox.svelte';
  import Icon from './Icon.svelte';
  import { imageUrl as localImageUrl, uploadUrl as localUploadUrl } from '#lib/api.js';
  import { useMachine } from '#lib/machineContext.js';
  // Another machine's session: its images and files are on that machine's disk.
  const machineOf = useMachine();
  const imageUrl = (p) => localImageUrl(p, machineOf());
  const uploadUrl = (p) => localUploadUrl(p, machineOf());

  // `images` : absolute paths of images attached to the message (extracted by splitMessageImages).
  // Rendered as thumbnails; clicking one opens a full-size lightbox (Esc or click closes).
  // `files`: other attachments (uploads dir), rendered as links that open or download them.
  let { images = [], files = [] } = $props();
  let zoom = $state(null);
  const name = (p) => p.slice(p.lastIndexOf('/') + 1);
  // a thumbnail that fails to load (image gone / not under the served dir) just hides itself.
  function hide(e) { const b = e.currentTarget.closest('.msg-img'); if (b) b.style.display = 'none'; }
</script>

{#if images.length || files.length}
  <div class="msg-imgs">
    {#each images as p}
      <button class="msg-img" title="{name(p)} — click to expand" onclick={() => (zoom = imageUrl(p))}>
        <img src={imageUrl(p)} alt={name(p)} loading="lazy" onerror={hide} />
      </button>
    {/each}
    {#each files as p}
      <a class="msg-file" href={uploadUrl(p)} target="_blank" rel="noopener" title={p}>
        <Icon name="file" size={13} /><span class="mf-name">{name(p)}</span><Icon name="external" size={13} />
      </a>
    {/each}
  </div>
{/if}

<Lightbox src={zoom} onclose={() => (zoom = null)} />

<style>
  .msg-imgs { display: flex; flex-wrap: wrap; gap: var(--space-8); margin: var(--space-2) 0 var(--space-6); }
  .msg-img {
    padding: 0; border: 1px solid var(--border); border-radius: var(--radius-8); background: var(--bg2);
    cursor: zoom-in; overflow: hidden; line-height: 0; max-width: 220px;
  }
  .msg-img:hover { border-color: var(--accent); }
  .msg-img img { display: block; max-width: 220px; max-height: 160px; object-fit: contain; }
  .msg-file {
    display: inline-flex; align-items: center; gap: var(--space-6); max-width: 260px; align-self: flex-start;
    padding: var(--space-6) var(--space-10); border: 1px solid var(--border); border-radius: var(--radius-8);
    background: var(--bg2); color: var(--text); text-decoration: none; font-size: var(--t-ui);
  }
  .msg-file:hover { border-color: var(--accent); background: var(--bg3); }
  .mf-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }

</style>
