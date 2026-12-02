<script>
  // In-browser folder picker: browses the folders of the machine that runs hooked through
  // /api/dirs, so it works from any browser (a native dialog would open on the server's screen).
  // r = { start?, title?, onPick(dir), onClose() }: onClose runs when it closes without a pick.
  import { onDestroy } from 'svelte';
  import { closeModal } from '#lib/state.svelte.js';
  import { listDirs } from '#lib/api.js';
  import Icon from '#lib/components/Icon.svelte';

  let { r } = $props();

  let cur = $state(null);      // last /api/dirs answer
  let pathInput = $state('');
  let filter = $state('');
  let hidden = $state(false);
  let loading = $state(false);
  let error = $state('');
  let seq = 0;

  async function go(p) {
    const n = ++seq;
    loading = true;
    error = '';
    try {
      const d = await listDirs(p, hidden);
      if (n !== seq) return;
      cur = d;
      pathInput = d.dir;
      filter = '';
      if (d.error) error = `Cannot read this folder (${d.error})`;
    } catch (e) {
      if (n === seq) error = String(e.message || e);
    } finally {
      if (n === seq) loading = false;
    }
  }

  // svelte-ignore state_referenced_locally
  go(r?.start || '');

  const shown = $derived.by(() => {
    const list = cur?.entries || [];
    const q = filter.trim().toLowerCase();
    return q ? list.filter((e) => e.name.toLowerCase().includes(q)) : list;
  });

  // Breadcrumb: one clickable segment per ancestor of the current folder.
  const crumbs = $derived.by(() => {
    const dir = cur?.dir || '';
    if (!dir) return [];
    const parts = dir.split('/').filter(Boolean);
    const out = [{ name: '/', path: '/' }];
    let acc = '';
    for (const p of parts) { acc += '/' + p; out.push({ name: p, path: acc }); }
    return out;
  });

  let picked = false;
  function pick(dir) {
    const cb = r?.onPick;
    picked = !!dir;
    closeModal();
    if (dir && typeof cb === 'function') cb(dir);
  }
  // Escape, the backdrop, the close button and Cancel all unmount the modal.
  onDestroy(() => { if (!picked) r?.onClose?.(); });

  function onFilterKey(e) {
    if (e.key === 'Enter' && shown.length === 1) { e.preventDefault(); go(shown[0].path); }
    else if (e.key === 'Backspace' && !filter && cur?.parent) { e.preventDefault(); go(cur.parent); }
  }

  function toggleHidden() { hidden = !hidden; go(cur?.dir || ''); }
</script>

<div class="fp">
  <div class="fp-title">{r?.title || 'Select a folder'}</div>
  <div class="fp-sub">Folders on the machine that runs hooked</div>

  <form class="fp-path" onsubmit={(e) => { e.preventDefault(); go(pathInput); }}>
    <button type="button" class="fp-ico" title="Parent folder" aria-label="Parent folder" disabled={!cur?.parent} onclick={() => go(cur.parent)}><Icon name="arrow-up" size={15} /></button>
    <button type="button" class="fp-ico" title="Home folder" aria-label="Home folder" onclick={() => go(cur?.home || '~')}><Icon name="home" size={15} /></button>
    <input class="lf-input fp-input" spellcheck="false" autocomplete="off" bind:value={pathInput} aria-label="Path" />
    <button type="submit" class="fp-ico" title="Go to this path" aria-label="Go to this path"><Icon name="arrow-right" size={15} /></button>
  </form>

  <div class="fp-crumbs">
    {#each crumbs as c, i (c.path)}
      {#if i > 1}<span class="fp-sep">/</span>{/if}
      <button class="fp-crumb" class:last={i === crumbs.length - 1} onclick={() => go(c.path)}>{c.name}</button>
    {/each}
  </div>

  <div class="fp-tools">
    <!-- svelte-ignore a11y_autofocus -->
    <input type="search" class="lf-input fp-filter" placeholder="Filter…" bind:value={filter} onkeydown={onFilterKey} autofocus />
    <button class="fp-toggle" class:on={hidden} aria-pressed={hidden} onclick={toggleHidden} title="Show hidden folders">
      <Icon name={hidden ? 'eye' : 'eye-off'} size={14} /> Hidden
    </button>
  </div>

  <div class="lf-picklist fp-list" role="listbox" aria-label="Folders" aria-busy={loading}>
    {#if error}
      <div class="lf-empty fp-err">{error}</div>
    {:else if !cur}
      <div class="lf-empty">Loading…</div>
    {:else if !shown.length}
      <div class="lf-empty">{filter ? 'No folder matches' : 'No subfolder'}</div>
    {:else}
      {#each shown as e (e.path)}
        <div class="lf-pick fp-row" role="option" aria-selected="false" tabindex="0"
             onclick={() => go(e.path)}
             onkeydown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); go(e.path); } }}>
          <Icon name="folder" size={15} color={e.git ? 'var(--accent)' : 'var(--muted)'} />
          <span class="fp-name">{e.name}</span>
          {#if e.git}<span class="fp-git" title="git repository"><Icon name="git" size={13} /></span>{/if}
          <button class="fp-use" title="Use this folder" onclick={(ev) => { ev.stopPropagation(); pick(e.path); }}>Use</button>
        </div>
      {/each}
      {#if cur.truncated}<div class="lf-empty">Too many folders: only the first ones are shown. Type a filter or a path.</div>{/if}
    {/if}
  </div>

  <div class="fp-foot">
    <button class="cf-btn fp-cancel" onclick={closeModal}>Cancel</button>
    <button class="cf-btn fp-ok" disabled={!cur || loading} onclick={() => pick(cur.dir)}>
      <Icon name="check" size={14} tint={false} /> Select this folder
    </button>
  </div>
</div>

<style>
  .fp-title { font-size: var(--t-title); line-height: var(--lh-title); font-weight: 800; padding-right: var(--space-24); }
  .fp-sub { font-size: var(--t-meta); color: var(--muted); margin-top: var(--space-2); }
  .fp-path { display: flex; gap: var(--space-6); margin-top: var(--space-14); align-items: center; }
  .fp-input { flex: 1; font-family: var(--mono); font-size: var(--t-ui); }
  .fp-ico { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; border-radius: var(--radius-8); border: 1px solid var(--border); background: var(--chip); color: var(--text); cursor: pointer; }
  .fp-ico:hover:not(:disabled) { background: var(--hover); }
  .fp-ico:disabled { opacity: .4; cursor: default; }
  .fp-crumbs { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin-top: var(--space-8); font-family: var(--mono); font-size: var(--t-micro); }
  .fp-crumb { background: none; border: none; color: var(--muted); cursor: pointer; padding: var(--space-2) var(--space-4); border-radius: var(--radius-5); font: inherit; }
  .fp-crumb:hover { background: var(--hover); color: var(--text); }
  .fp-crumb.last { color: var(--text); font-weight: 700; }
  .fp-sep { color: var(--muted); opacity: .6; }
  .fp-tools { display: flex; gap: var(--space-6); margin-top: var(--space-10); align-items: center; }
  .fp-filter { flex: 1; }
  .fp-toggle { flex: none; display: inline-flex; align-items: center; gap: var(--space-5); border: 1px solid var(--border); background: var(--chip); color: var(--muted); border-radius: var(--radius-8); padding: var(--space-6) var(--space-10); font: inherit; font-size: var(--t-ui); cursor: pointer; }
  .fp-toggle.on { color: var(--accent); border-color: var(--accent); background: var(--accent-soft); }
  .fp-list { height: min(360px, 45vh); max-height: none; }
  .fp-row { gap: var(--space-8); padding: var(--space-6) var(--space-12); }
  .fp-name { flex: 1; min-width: 0; font-size: var(--t-ui); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .fp-git { color: var(--muted); display: inline-flex; }
  .fp-use { flex: none; opacity: 0; background: var(--accent-soft); color: var(--accent); border: none; border-radius: var(--radius-6); padding: var(--space-2) var(--space-8); font: inherit; font-size: var(--t-micro); font-weight: 700; cursor: pointer; }
  .fp-row:hover .fp-use, .fp-row:focus-within .fp-use { opacity: 1; }
  .fp-err { color: var(--danger); }
  .fp-foot { display: flex; justify-content: flex-end; align-items: center; gap: var(--space-8); margin-top: var(--space-16); }
  .cf-btn { display: inline-flex; align-items: center; justify-content: center; gap: var(--space-6); border-radius: var(--radius-9); padding: var(--space-8) var(--space-16); font: inherit; font-size: var(--t-ui); font-weight: 600; cursor: pointer; border: 1px solid transparent; }
  .fp-cancel { background: var(--chip); color: var(--text); border-color: var(--border); }
  .fp-cancel:hover { background: var(--hover); }
  .fp-ok { background: var(--accent); color: var(--accent-fg); font-weight: 700; }
  .fp-ok:hover:not(:disabled) { background: var(--accent-d); }
  .fp-ok:disabled { opacity: .5; cursor: default; }
  @media (hover: none) { .fp-use { opacity: 1; } }
</style>
