<script>
  import { untrack } from 'svelte';
  import Icon from '#lib/components/Icon.svelte';
  import Markdown from './Markdown.svelte';
  import DiffView from './DiffView.svelte';
  import { answerPrApproval, getPrApprovalChanges } from '#lib/api.js';
  import { loadSessions, ui } from '#lib/state.svelte.js';
  import { agentName } from '#lib/format.js';

  // A pull request the agent asked to open (request_pr_approval tool, server/prApprovals.js).
  // The user reads the branch's changes, edits the title and the description, then opens it,
  // opens it as a draft or denies it. The desktop app shows the same request in its PR window:
  // the first answer wins.
  let { pr, provider = 'claude' } = $props();

  let title = $state('');
  let body = $state('');
  let note = $state('');
  let editBody = $state(false);
  let busy = $state(false);
  let status = $state('');
  let diff = $state(null);       // { changes, commits } once loaded
  let diffError = $state('');
  let showDiff = $state(false);
  let openFile = $state(null);

  // Reset the fields only when the request really changes (a list refresh hands a new object).
  let shownId = null;
  $effect(() => {
    const id = pr?.id;
    if (!id || id === shownId) return;
    shownId = id;
    untrack(() => {
      title = pr.title || '';
      body = pr.body || '';
      note = ''; status = ''; editBody = false;
      diff = null; diffError = ''; showDiff = false; openFile = null;
    });
  });

  async function loadDiff() {
    showDiff = !showDiff;
    if (!showDiff || diff) return;
    try {
      diff = await getPrApprovalChanges(pr.id, pr.session);
      if (diff.changes?.length === 1) openFile = diff.changes[0].file;
    } catch (e) {
      diffError = 'Could not read the changes: ' + e.message;
    }
  }

  async function act(decision) {
    if (busy) return;
    busy = true; status = '';
    const res = await answerPrApproval(pr.id, decision, title, body, note, pr.session);
    busy = false;
    if (res.ok) setTimeout(() => { loadSessions(); ui.tick++; }, 300);
    else status = (res.data && res.data.error) || ('HTTP ' + res.status);
  }

  const lines = (s) => (s ? s.split('\n').length : 0);
</script>

<div class="pr-card">
  <div class="pr-head">
    <span class="pr-ico"><Icon name="git-branch" size={16} /></span>
    <span class="pr-title">{agentName(provider)} wants to open a pull request</span>
  </div>

  <div class="pr-meta">
    <div class="pr-repo">{pr.repo || '?'}</div>
    <div class="pr-row"><span class="pr-k">branch</span><code>{pr.head || '?'}</code> → <code>{pr.base || 'default branch'}</code></div>
    {#if pr.workdir}<div class="pr-row"><span class="pr-k">checkout</span><code>{pr.workdir}</code></div>{/if}
    {#if pr.context}<div class="pr-ctx">{pr.context}</div>{/if}
  </div>

  <label class="pr-label" for="pr-title-{pr.id}">Title</label>
  <input id="pr-title-{pr.id}" class="pr-input" bind:value={title} disabled={busy} />

  <div class="pr-label-row">
    <span class="pr-label">Description</span>
    <button class="pr-link" onclick={() => (editBody = !editBody)}>{editBody ? 'Preview' : 'Edit'}</button>
  </div>
  {#if editBody}
    <textarea class="pr-input pr-body" bind:value={body} rows={Math.min(18, Math.max(6, lines(body) + 1))} disabled={busy}></textarea>
  {:else}
    <div class="pr-preview md">{#if body.trim()}<Markdown text={body} />{:else}<span class="pr-empty">No description</span>{/if}</div>
  {/if}

  <button class="pr-diff-toggle" onclick={loadDiff}>
    <span class="chev" class:open={showDiff}><Icon name="chevron-right" size={13} /></span>
    Changes{#if diff} · {diff.changes?.length || 0} file{diff.changes?.length === 1 ? '' : 's'}{#if diff.commits?.length}, {diff.commits.length} commit{diff.commits.length === 1 ? '' : 's'}{/if}{/if}
  </button>
  {#if showDiff}
    <div class="pr-diff">
      {#if diffError}<div class="pr-empty">{diffError}</div>
      {:else if !diff}<div class="pr-empty">Loading the changes…</div>
      {:else if !diff.changes?.length}<div class="pr-empty">No change found between {pr.base || 'the base'} and {pr.head}. Is the branch in this checkout?</div>
      {:else}
        {#each diff.changes as c (c.file)}
          <div class="pr-file">
            <button class="pr-file-head" onclick={() => (openFile = openFile === c.file ? null : c.file)}>
              <span class="chev" class:open={openFile === c.file}><Icon name="chevron-right" size={12} /></span>
              {#if c.badge}<span class="pr-badge">{c.badge}</span>{/if}
              <span class="pr-path">{diff.root && c.file.startsWith(diff.root + '/') ? c.file.slice(diff.root.length + 1) : c.name}</span>
            </button>
            {#if openFile === c.file}
              {#if c.binary}<div class="pr-empty">Binary file</div>
              {:else}<DiffView oldStr={c.ops?.[0]?.old || ''} newStr={c.ops?.[0]?.new || ''} name={c.name} mode="unified" compact />{/if}
            {/if}
          </div>
        {/each}
      {/if}
    </div>
  {/if}

  <input class="pr-input pr-note" bind:value={note} placeholder="Note for the agent (optional)" disabled={busy} />

  <div class="pr-actions">
    <button class="btn deny" disabled={busy} onclick={() => act('denied')}>Deny</button>
    <span class="grow"></span>
    {#if status}<span class="pr-status">{status}</span>{/if}
    <button class="btn" disabled={busy || !title.trim()} onclick={() => act('draft')}>Open as draft</button>
    <button class="btn approve" disabled={busy || !title.trim()} onclick={() => act('open')}>Open PR</button>
  </div>
</div>

<style>
  .pr-card {
    margin-top: var(--space-20); padding: var(--space-16) var(--space-18) var(--space-14); background: var(--surface);
    border: 1px solid color-mix(in srgb, var(--accent) 50%, var(--border)); border-radius: var(--radius-18);
    box-shadow: var(--shadow); display: flex; flex-direction: column; gap: var(--space-8);
  }
  .pr-head { display: flex; align-items: center; gap: var(--space-9); margin-bottom: var(--space-4); }
  .pr-title { font-size: var(--t-meta); font-weight: 700; text-transform: uppercase; letter-spacing: .05em; color: var(--accent-d); }
  .pr-meta { padding: var(--space-10) var(--space-12); background: var(--code-inline); border-radius: var(--radius-10); display: flex; flex-direction: column; gap: var(--space-3); }
  .pr-repo { font-family: var(--mono); font-weight: 600; color: var(--text); }
  .pr-row { font-size: var(--t-meta); color: var(--muted); overflow-wrap: anywhere; }
  .pr-row code { font-family: var(--mono); color: var(--text); }
  .pr-k { display: inline-block; min-width: 64px; color: var(--muted); }
  .pr-ctx { font-size: var(--t-meta); color: var(--text); margin-top: var(--space-3); }
  .pr-label { font-size: var(--t-meta); font-weight: 600; color: var(--muted); }
  .pr-label-row { display: flex; align-items: baseline; gap: var(--space-8); }
  .pr-link { border: none; background: none; color: var(--accent); cursor: pointer; font: inherit; font-size: var(--t-meta); padding: 0; }
  .pr-input { width: 100%; box-sizing: border-box; font: inherit; font-size: var(--t-ui); padding: var(--space-6) var(--space-8); border: 1px solid var(--border); border-radius: var(--radius-8); background: var(--surface); color: var(--text); }
  .pr-input:focus { outline: none; border-color: var(--accent); }
  .pr-body { font-family: var(--mono); font-size: var(--t-meta); resize: vertical; }
  .pr-preview { font-size: var(--t-body); line-height: 1.55; max-height: 280px; overflow: auto; padding: var(--space-8) var(--space-10); border: 1px solid var(--border); border-radius: var(--radius-8); overflow-wrap: anywhere; }
  .pr-empty { color: var(--muted); font-size: var(--t-meta); font-style: italic; }
  .pr-diff-toggle, .pr-file-head { display: flex; align-items: center; gap: var(--space-6); border: none; background: none; cursor: pointer; font: inherit; color: var(--text); padding: var(--space-4) 0; text-align: left; }
  .pr-diff-toggle { font-size: var(--t-ui); font-weight: 600; }
  .chev { display: inline-flex; transition: transform .12s; }
  .chev.open { transform: rotate(90deg); }
  .pr-diff { display: flex; flex-direction: column; gap: var(--space-4); max-height: 520px; overflow: auto; border: 1px solid var(--border); border-radius: var(--radius-8); padding: var(--space-6) var(--space-8); }
  .pr-file-head { font-size: var(--t-meta); width: 100%; }
  .pr-path { font-family: var(--mono); overflow-wrap: anywhere; }
  .pr-badge { font-family: var(--mono); font-size: var(--t-micro); padding: 0 var(--space-4); border-radius: var(--radius-5); background: var(--code-inline); color: var(--muted); }
  .pr-actions { display: flex; align-items: center; gap: var(--space-8); margin-top: var(--space-6); }
  .grow { flex: 1; }
  .btn { font: inherit; font-size: var(--t-ui); font-weight: 600; padding: var(--space-6) var(--space-12); border-radius: var(--radius-9); border: 1px solid var(--border); background: var(--surface); color: var(--text); cursor: pointer; }
  .btn:hover:not(:disabled) { border-color: var(--accent); }
  .btn:disabled { opacity: .5; cursor: default; }
  .btn.approve { background: var(--accent); color: #fff; border-color: var(--accent); }
  .btn.deny { color: var(--danger, #c0392b); }
  .pr-status { font-size: var(--t-meta); color: var(--danger, #c0392b); }
</style>
