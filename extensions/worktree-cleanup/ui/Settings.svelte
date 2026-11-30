<script>
  // The worktree-cleanup extension's settings section: the rules (settings.json
  // `worktrees.cleanup`, read by the loop at each pass), "Clean up now" and the last report.
  import { onMount } from 'svelte';
  import { settings, updateSettings, jget, jpost, Icon } from '@hooked/ext/ui';

  const rules = $derived(settings.worktrees?.cleanup || {});
  const on = $derived(!!rules.onArchive || rules.inactiveDays > 0);
  const save = (patch) => updateSettings({ worktrees: { ...settings.worktrees, cleanup: { ...settings.worktrees?.cleanup, ...patch } } });
  const short = (p) => p.replace(/^\/Users\/[^/]+|^\/home\/[^/]+/, '~');
  let cleaning = $state(false);
  let report = $state(null);
  let error = $state('');

  onMount(async () => {
    try { report ??= (await jget('/api/worktree-cleanup')).last; } catch (_) {}
  });

  async function cleanUp() {
    cleaning = true;
    error = '';
    const res = await jpost('/api/worktree-cleanup', {}).catch((e) => ({ ok: false, data: { error: e.message } }));
    cleaning = false;
    if (!res.ok) { error = '✗ ' + (res.data?.error || 'failed'); return; }
    report = res.data;
    // The worktree list of Settings → Worktrees rescans on this.
    window.dispatchEvent(new CustomEvent('hooked:worktrees-changed'));
  }
</script>

<h2>Worktree cleanup</h2>
<label class="check">
  <input type="checkbox" checked={!!rules.onArchive} onchange={(e) => save({ onArchive: e.currentTarget.checked })} />
  <span>Remove a worktree once every session in it is archived (checked a few seconds after you archive one, then hourly)</span>
</label>
<div class="cmd-row">
  <label class="dg-field">Also remove worktrees idle for
    <select class="dg-sel" value={String(rules.inactiveDays || 0)} onchange={(e) => save({ inactiveDays: parseInt(e.currentTarget.value, 10) })}>
      {#each [0, 3, 7, 14, 30, 90] as d}<option value={String(d)}>{d === 0 ? 'never' : d + ' days'}</option>{/each}
    </select>
  </label>
  <button class="save" onclick={cleanUp} disabled={cleaning || !on}>{#if cleaning}<Icon name="queued" size={14} />{:else}<Icon name="trash" size={14} />{/if} Clean up now</button>
  {#if error}<span class="status">{error}</span>{/if}
</div>
<p class="hint" style="margin:var(--space-6) 0 0">Only worktrees hooked created. A worktree with uncommitted or untracked files, or with a running session, is kept; ignored files (<code>.env</code>, build output) go with it. The branch stays unless it is merged, and resuming one of its sessions checks the worktree out again.</p>
{#if report}
  {#if !report.removed.length && !report.kept.length && !report.failed.length}
    <p class="hint" style="margin-top:var(--space-8)">Nothing to clean up.</p>
  {:else}
    <ul class="rc-list">
      {#each report.removed as x (x.path)}
        <li class="rc-row wt-row"><span class="rc-path" title={x.path}>{short(x.path)}<span class="wt-branch">{x.branch || ''}</span></span>
          <span class="rc-state"><span class="badge">removed · {x.reason}</span>{#if x.branchDeleted}<span class="badge">branch deleted</span>{/if}</span></li>
      {/each}
      {#each report.kept as x (x.path)}
        <li class="rc-row wt-row"><span class="rc-path" title={x.path}>{short(x.path)}<span class="wt-branch">{x.branch || ''}</span></span>
          <span class="rc-state"><span class="badge dirty">kept · {x.why}</span></span></li>
      {/each}
      {#each report.failed as x (x.path)}
        <li class="rc-row wt-row"><span class="rc-path" title={x.path}>{short(x.path)}<span class="wt-branch">{x.branch || ''}</span></span>
          <span class="rc-state"><span class="badge dirty">failed · {x.error}</span></span></li>
      {/each}
    </ul>
  {/if}
{/if}
