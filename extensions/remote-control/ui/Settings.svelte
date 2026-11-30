<script>
  import { onMount } from 'svelte';
  import { settings, updateSettings, data, knownProjects, pickFolder, jget, Icon } from '@hooked/ext/ui';

  const projs = $derived(knownProjects(data.sessions));
  // The remote-control extension's settings section. Projects the hooked server keeps a
  // `claude remote-control` daemon alive for → start sessions on them from the Claude app. The list
  // lives in settings.remoteControlProjects; the extension reconciles the detached daemon processes
  // on every write. /api/remote-control is polled for the per-project daemon status (up / down /
  // missing path).
  const rcProjects = $derived(settings.remoteControlProjects || []);
  let rcStatus = $state([]);          // [{ project, name, running, exists }]
  let rcPicking = $state(false);
  const rcStatusFor = (p) => rcStatus.find((r) => r.project === p) || null;
  async function loadRcStatus() {
    try { rcStatus = (await jget('/api/remote-control')).projects || []; } catch (_) { rcStatus = []; }
  }
  function addRcProject(cwd) {
    if (!cwd || rcProjects.includes(cwd)) return;
    updateSettings({ remoteControlProjects: [...rcProjects, cwd] }).then(loadRcStatus);
  }
  function removeRcProject(cwd) {
    updateSettings({ remoteControlProjects: rcProjects.filter((p) => p !== cwd) }).then(loadRcStatus);
  }
  async function browseRcProject() {
    if (rcPicking) return;
    rcPicking = true;
    try {
      const r = await pickFolder();
      if (r.ok && r.data?.dir) addRcProject(r.data.dir);
    } finally {
      rcPicking = false;
    }
  }
  onMount(() => {
    loadRcStatus();
    // A daemon takes a moment to come up after an add: the status is refreshed periodically.
    const t = setInterval(loadRcStatus, 4000);
    return () => clearInterval(t);
  });
</script>

<h2>Remote control</h2>
<p class="hint">Projects the hooked server keeps a <code>claude remote-control</code> server running for, so each shows up as a launchable <strong>environment</strong> in the Claude app (start new sessions on it from claude.ai/code or mobile). Each daemon runs as a detached process (supervised by a restart loop, so it self-heals if it exits) and is hidden from the dashboard. Removing a project stops its daemon.</p>
<div class="cmd-row">
  <select class="cmd-input" value="" onchange={(e) => { addRcProject(e.currentTarget.value); e.currentTarget.value = ''; }}>
    <option value="">— Add a project… —</option>
    {#each projs as [cwd, name] (cwd)}
      {#if !rcProjects.includes(cwd)}
        <option value={cwd}>{name} — {cwd}</option>
      {/if}
    {/each}
  </select>
  <button class="save" onclick={browseRcProject} disabled={rcPicking}>{#if rcPicking}<Icon name="queued" size={14} />{:else}<Icon name="folder-open" size={14} />{/if} Browse…</button>
</div>
{#if rcProjects.length}
  <ul class="rc-list">
    {#each rcProjects as cwd (cwd)}
      {@const st = rcStatusFor(cwd)}
      <li class="rc-row">
        <span class="rc-dot" class:on={st?.running} class:err={st && !st.exists} title={st ? (!st.exists ? 'Path is not a directory' : st.running ? 'Daemon running' : 'Daemon down') : 'Unknown'}></span>
        <span class="rc-path" title={cwd}>{cwd}</span>
        <span class="rc-state">{st ? (!st.exists ? 'missing path' : st.running ? 'running' : 'starting…') : ''}</span>
        <button class="rc-rm" onclick={() => removeRcProject(cwd)} title="Stop daemon & remove" aria-label="Stop daemon & remove"><Icon name="close" size={13} /></button>
      </li>
    {/each}
  </ul>
{:else}
  <p class="hint" style="margin-top:var(--space-8)">No projects yet — add one to expose it to the Claude app.</p>
{/if}
