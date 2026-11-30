<script>
  // The auto-pull extension's settings section: the switch (settings.json `autoPullProjects`, read
  // by the loop at each tick), "Pull now" and the last report.
  import { onMount } from 'svelte';
  import { settings, updateSettings, jget, jpost, Icon } from '@hooked/ext/ui';

  let pulling = $state(false);
  let report = $state(null);
  let error = $state('');
  const shown = $derived(report ? report.checkouts.filter((c) => c.result !== 'up to date') : []);
  const short = (p) => p.replace(/^\/Users\/[^/]+|^\/home\/[^/]+/, '~');

  onMount(async () => {
    try { report ??= (await jget('/api/auto-pull')).last; } catch (_) {}
  });

  async function pull() {
    pulling = true;
    error = '';
    const res = await jpost('/api/auto-pull', {}).catch((e) => ({ ok: false, data: { error: e.message } }));
    pulling = false;
    if (res.ok) report = res.data;
    else error = '✗ ' + (res.data?.error || 'failed');
  }
</script>

<h2>Main checkouts</h2>
<label class="check">
  <input type="checkbox" checked={!!settings.autoPullProjects} onchange={(e) => updateSettings({ autoPullProjects: e.currentTarget.checked })} />
  <span>Keep the main checkout of each repository up to date (fast-forward from its upstream every 10 minutes)</span>
</label>
<div class="cmd-row">
  <button class="save" onclick={pull} disabled={pulling}>{#if pulling}<Icon name="queued" size={14} />{:else}<Icon name="git-branch" size={14} />{/if} Pull now</button>
  {#if error}<span class="status">{error}</span>{/if}
</div>
<p class="hint" style="margin:var(--space-6) 0 0">Repositories of the sessions of the last 30 days. Only a checkout on its default branch with no changed or untracked file, no local commit and no running session is pulled; anything else is left alone.</p>
{#if report}
  {#if !shown.length}
    <p class="hint" style="margin-top:var(--space-8)">{report.checkouts.length} checkout{report.checkouts.length === 1 ? '' : 's'} up to date.</p>
  {:else}
    <ul class="rc-list">
      {#each shown as c (c.path)}
        <li class="rc-row wt-row"><span class="rc-path" title={c.path}>{short(c.path)}<span class="wt-branch">{c.branch || ''}</span></span>
          <span class="rc-state"><span class="badge" class:dirty={c.result !== 'pulled'}>{c.result === 'pulled' ? `pulled ${c.commits} commit${c.commits === 1 ? '' : 's'}` : `${c.result} · ${c.why}`}</span></span></li>
      {/each}
    </ul>
    {#if report.checkouts.length > shown.length}<p class="hint" style="margin-top:var(--space-4)">{report.checkouts.length - shown.length} more up to date.</p>{/if}
  {/if}
{/if}
