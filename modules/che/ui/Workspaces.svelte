<script>
  // The Workspaces page (che module): sessions in fresh Eclipse Che workspaces. "New workspace"
  // posts a repository, a branch and a prompt (POST /api/che/workspaces); the controller creates the
  // DevWorkspace, waits for it to join this hub as a machine, then launches the session there. The
  // list follows each workspace through starting → running → stopped (idle) and links its session.
  //
  // The configuration (namespace, image, hub URL, idle rules) is the owner's: GET /api/che/config
  // answers 403 for anyone else and the panel stays hidden. Keys set by the environment (the Helm
  // chart) show read-only.
  import { untrack } from 'svelte';
  import { page } from '$app/state';
  import { jget, jpost } from '#lib/api.js';
  import { ago } from '#lib/format.js';
  import Icon from '#lib/components/Icon.svelte';

  const README = 'https://github.com/qjoly/hooked/blob/main/modules/che/README.md';
  const MODES = [['', 'default mode'], ['acceptEdits', 'accept edits'], ['auto', 'auto'], ['plan', 'plan']];
  const PHASES = { starting: 'starting', launching: 'launching', running: 'running', stopped: 'stopped', failed: 'failed' };
  const CONFIG_KEYS = [
    ['namespace', 'Namespace', 'hooked-workspaces'],
    ['hubUrl', 'Hub URL (as workspaces reach it)', 'http://hooked.hooked.svc:4123'],
    ['image', 'Workspace image', 'ghcr.io/qjoly/hooked:latest'],
    ['idleMinutes', 'Idle after (minutes)', '60'],
    ['onIdle', 'When idle (stop | delete)', 'stop'],
    ['deleteAfterHours', 'Delete stopped after (hours, 0 = never)', '72'],
    ['maxWorkspaces', 'At most (workspaces)', '5'],
    ['memoryLimit', 'Memory limit', '4Gi'],
    ['cpuLimit', 'CPU limit', '2'],
  ];

  let workspaces = $state(null);
  let config = $state(null);
  let error = $state('');
  let msg = $state('');
  let busy = $state(false);

  // New session → "Che workspace…" lands here with ?new=1: the form opens.
  let open = $state(untrack(() => page.url.searchParams.get('new') === '1'));
  let repo = $state('');
  let branch = $state('');
  let devfile = $state('');
  let prompt = $state('');
  let mode = $state('');

  let canConfigure = $state(false);
  let cfgOpen = $state(false);
  let draft = $state({});

  async function load() {
    try {
      const d = await jget('/api/che/workspaces');
      workspaces = d.workspaces || [];
      config = d.config || null;
      error = '';
    } catch (e) { error = e.message; }
  }
  async function loadConfig() {
    try { const d = await jget('/api/che/config'); canConfigure = true; config = d.config; } catch (_) { canConfigure = false; }
  }
  $effect(() => {
    load();
    loadConfig();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  });

  async function create() {
    busy = true;
    const res = await jpost('/api/che/workspaces', { repo, branch, devfile, prompt, mode: mode || undefined });
    busy = false;
    if (!res.ok) { msg = res.data?.error || 'could not create the workspace'; return; }
    msg = '';
    open = false;
    prompt = '';
    load();
  }
  async function remove(w) {
    if (!confirm(`Delete the workspace “${w.label}”? Its DevWorkspace, volume and session are deleted, and its machine is revoked.`)) return;
    const r = await fetch('/api/che/workspaces?id=' + encodeURIComponent(w.id), { method: 'DELETE' });
    const d = await r.json().catch(() => ({}));
    msg = r.ok && d.ok ? '' : d.error || 'could not delete';
    load();
  }
  function editConfig() {
    draft = Object.fromEntries(CONFIG_KEYS.map(([k]) => [k, config?.[k] ?? '']));
    cfgOpen = true;
  }
  async function saveConfig() {
    const patch = Object.fromEntries(CONFIG_KEYS.filter(([k]) => !config?.pinned?.includes(k)).map(([k]) => [k, String(draft[k] ?? '').trim()]));
    for (const k of ['idleMinutes', 'deleteAfterHours', 'maxWorkspaces']) if (patch[k] !== undefined && patch[k] !== '') patch[k] = Number(patch[k]);
    const res = await jpost('/api/che/config', patch);
    if (!res.ok) { msg = res.data?.error || 'could not save'; return; }
    msg = '';
    config = res.data.config;
    cfgOpen = false;
    load();
  }
  const when = (ms) => (ms ? ago(new Date(ms).toISOString()) : '');
</script>

<div class="mc">
  <div class="mc-head">
    <h1>Workspaces {#if workspaces}<span class="count">{workspaces.length}</span>{/if}</h1>
    <div class="cmd-row" style="margin:0">
      {#if canConfigure}<button class="chip" onclick={editConfig}><Icon name="settings" size={13} /> Configure</button>{/if}
      <button class="save" onclick={() => (open = !open)} disabled={!!config?.problem}>New workspace</button>
    </div>
  </div>

  {#if config?.problem}
    <div class="panel"><p><strong>Not ready:</strong> {config.problem}.</p><p class="hint">See <a href={README} target="_blank" rel="noreferrer">modules/che/README.md</a> for the chart values and RBAC.</p></div>
  {/if}

  {#if cfgOpen}
    <div class="panel">
      {#each CONFIG_KEYS as [k, label, ph] (k)}
        <label class="field"><span>{label}</span>
          <input class="cmd-input" bind:value={draft[k]} placeholder={ph} disabled={config?.pinned?.includes(k)}
                 title={config?.pinned?.includes(k) ? 'set by the environment' : ''} />
        </label>
      {/each}
      <div class="cmd-row"><button class="save" onclick={saveConfig}>Save</button><button class="chip" onclick={() => (cfgOpen = false)}>Cancel</button></div>
    </div>
  {/if}

  {#if open}
    <div class="panel">
      <p class="hint">A fresh workspace clones the repository, starts hooked, joins this hub as a machine and runs your prompt there. It stops after {config?.idleMinutes ?? 60} minutes without activity.</p>
      <label class="field"><span>Repository</span><input class="cmd-input" bind:value={repo} placeholder="https://github.com/org/repo.git" /></label>
      <div class="cmd-row">
        <label class="field grow"><span>Branch</span><input class="cmd-input" bind:value={branch} placeholder="default branch" /></label>
        <label class="field grow"><span>Devfile (optional)</span><input class="cmd-input" bind:value={devfile} placeholder="https://…/devfile.yaml" /></label>
      </div>
      <label class="field"><span>Prompt</span><textarea class="cmd-input" rows="4" bind:value={prompt} placeholder="What should the session do?"></textarea></label>
      <div class="cmd-row">
        <select class="cmd-input sel" bind:value={mode}>{#each MODES as [v, l] (v)}<option value={v}>{l}</option>{/each}</select>
        <button class="save" onclick={create} disabled={busy || !repo.trim() || !prompt.trim()}>{busy ? 'Creating…' : 'Create and launch'}</button>
      </div>
    </div>
  {/if}

  {#if msg}<p class="status">{msg}</p>{/if}
  {#if error}<p class="status">{error}</p>{/if}

  {#if workspaces && !workspaces.length && !open}
    <div class="intro">
      <div class="intro-ico"><Icon name="package" size={28} /></div>
      No workspace yet. <strong>New workspace</strong> runs a session in a fresh Eclipse Che workspace, then deletes or stops it when it goes idle.
    </div>
  {:else if workspaces}
    <ul>
      {#each workspaces as w (w.id)}
        <li class="item">
          <span class="dot st-{w.phase === 'running' && w.nodeStatus === 'online' ? 'online' : w.phase === 'failed' ? 'incompatible' : 'off'}"></span>
          <div class="main">
            <span class="name">{w.label}</span>
            <span class="meta"><span class="id">{w.repo}</span>{#if w.branch} · {w.branch}{/if} · created {when(w.createdAt)}{#if w.lastActiveAt} · active {when(w.lastActiveAt)}{/if}</span>
            {#if w.message}<span class="meta">{w.message}</span>{/if}
          </div>
          {#if w.sessionId && w.nodeStatus === 'online'}<a class="chip" href={'/session/' + encodeURIComponent(w.sessionId)}>Open session</a>{/if}
          <span class="badge st-{w.phase === 'running' ? 'online' : w.phase === 'failed' ? 'incompatible' : ''}">{PHASES[w.phase] || w.phase}</span>
          <button class="rm" onclick={() => remove(w)} title="Delete" aria-label="Delete workspace {w.label}"><Icon name="close" size={13} /></button>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .mc { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 18px 24px 80px; max-width: 760px; }
  .mc-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-bottom: 12px; border-bottom: 1px solid var(--border); }
  h1 { margin: 0; font-size: var(--t-head); line-height: var(--lh-head); letter-spacing: -.01em; }
  .count { color: var(--muted); font-size: var(--t-body); font-weight: 600; margin-left: 6px; }
  .intro { color: var(--muted); padding: 18px 0; font-size: var(--t-body); line-height: 1.5; }
  .intro strong { color: var(--text); }
  .intro-ico { opacity: .5; margin-bottom: 6px; }
  .hint { font-size: var(--t-meta); color: var(--muted); margin: 6px 0; }
  .hint a { color: var(--accent); }
  .status { color: var(--muted); font-size: var(--t-ui); margin: 10px 0 0; }
  .panel { margin-top: 14px; padding: 12px 14px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg2); font-size: var(--t-ui); }
  .panel p { margin: 6px 0; }
  .field { display: flex; flex-direction: column; gap: 4px; margin-top: 8px; font-size: var(--t-meta); color: var(--muted); }
  .field.grow { flex: 1; min-width: 200px; }
  .cmd-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 8px; }
  .cmd-input { flex: 1; min-width: 200px; background: var(--surface); border: 1px solid var(--border2); border-radius: 8px; padding: 9px 12px; color: var(--text); font-size: var(--t-ui); font-family: inherit; }
  .cmd-input:focus { outline: none; border-color: var(--accent); }
  .cmd-input:disabled { opacity: .6; }
  textarea.cmd-input { resize: vertical; }
  .sel { flex: none; min-width: 0; }
  .save { display: inline-flex; align-items: center; gap: 6px; background: var(--accent); border: none; color: #fff; border-radius: 8px; padding: 9px 16px; cursor: pointer; font-weight: 600; font-size: var(--t-ui); }
  .save:hover { background: var(--accent-d); }
  .save:disabled { opacity: .5; cursor: default; }
  .chip { display: inline-flex; align-items: center; gap: 5px; background: var(--bg3); border: 1px solid var(--border); color: var(--text); border-radius: 20px; padding: 5px 12px; cursor: pointer; font-size: var(--t-ui); font-weight: 600; flex: none; text-decoration: none; }
  .chip:hover { border-color: var(--border2); }
  ul { list-style: none; margin: 0; padding: 6px 0; }
  .item { display: flex; align-items: center; gap: 10px; padding: 10px; border-radius: 8px; }
  .item:hover { background: var(--bg2); }
  .dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--muted); }
  .dot.st-online { background: var(--success); }
  .dot.st-incompatible { background: var(--warn); }
  .main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .name { font-weight: 600; font-size: var(--t-body); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .meta { color: var(--muted); font-size: var(--t-meta); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .id { font-family: var(--mono); }
  .badge { flex: none; font-size: var(--t-micro); font-weight: 700; text-transform: uppercase; letter-spacing: .03em; padding: 2px 7px; border-radius: 6px; background: var(--bg3); color: var(--muted); }
  .badge.st-online { color: var(--success); }
  .badge.st-incompatible { color: var(--warn); }
  .rm { flex: none; background: var(--surface); border: 1px solid var(--border); color: var(--muted); border-radius: 6px; width: 26px; height: 24px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
  .rm:hover { border-color: #f04438; color: #f04438; }
</style>
