<script>
  // Dock card: the tasks scheduled inside this session (server/sessionSchedules.js).
  import { ui } from '#lib/state.svelte.js';
  import { fmtSpan } from '#lib/format.js';
  import { watchSchedules, refreshSchedules, tasksOf, scheduleOp, scheduleStatus, scheduleIcon } from '#lib/sessionSchedules.svelte.js';
  import Icon from './Icon.svelte';

  let { id } = $props();
  let open = $state(false);
  let adding = $state(false);
  let when = $state('');
  let prompt = $state('');
  let times = $state('');
  let error = $state('');
  let now = $state(Date.now());

  const tasks = $derived(tasksOf(id).sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity)));
  $effect(() => watchSchedules());
  // A `/later` sent from the composer bumps ui.tick.
  $effect(() => { ui.tick; refreshSchedules(); });
  $effect(() => {
    if (!tasks.length) return;
    const t = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(t);
  });

  async function op(body) {
    error = '';
    const r = await scheduleOp(body);
    if (!r.ok) error = r.data?.error || 'HTTP ' + r.status;
    return r.ok;
  }
  async function add() {
    const ok = await op({ op: 'add', session: id, when, prompt, times: times ? Number(times) : null });
    if (ok) { when = ''; prompt = ''; times = ''; adding = false; open = true; }
  }
</script>

<div class="dcard">
  <div class="dh">
    <button class="dh-t" onclick={() => (open = !open)}>Scheduled <span class="dh-n">{tasks.length || ''}</span></button>
    <button class="dh-add" title="Schedule a prompt in this session" aria-label="Schedule" onclick={() => { adding = !adding; open = true; }}><Icon name="plus" size={13} /></button>
  </div>
  {#if adding}
    <div class="form">
      <input class="in" placeholder="in 30m · at 15:00 · every 10m · cron 0 9 * * 1-5" bind:value={when} />
      <textarea class="in" rows="3" placeholder="Prompt sent into this session" bind:value={prompt}></textarea>
      <div class="row">
        <input class="in times" type="number" min="1" placeholder="times" title="Recurring only: stop after N runs" bind:value={times} />
        <button class="btn" disabled={!when.trim() || !prompt.trim()} onclick={add}>Schedule</button>
      </div>
    </div>
  {/if}
  {#if error}<p class="err">{error}</p>{/if}
  {#if open || tasks.length}
    <div class="db">
      {#each tasks as t (t.id)}
        <div class="task" class:paused={t.paused}>
          <div class="line">
            <Icon name={scheduleIcon(t)} size={12} />
            <span class="lbl">{t.label}{#if t.kind !== 'once'} · {t.runs}{t.times ? '/' + t.times : ''} runs{/if}</span>
            <span class="st">{scheduleStatus(t, now, fmtSpan)}</span>
          </div>
          <div class="pr" title={t.prompt}>{t.prompt}</div>
          <div class="acts">
            <button onclick={() => op({ op: 'run', id: t.id, session: t.session })} disabled={t.inFlight} title="Run now">Run</button>
            {#if t.paused}
              <button onclick={() => op({ op: 'resume', id: t.id, session: t.session })}>Resume</button>
            {:else}
              <button onclick={() => op({ op: 'pause', id: t.id, session: t.session })}>Pause</button>
            {/if}
            <button onclick={() => op({ op: 'cancel', id: t.id, session: t.session })}>Cancel</button>
            {#if t.createdBy === 'agent'}<span class="by">set by the agent</span>{/if}
          </div>
        </div>
      {:else}
        <p class="empty">Nothing scheduled. <code>/later in 30m …</code> in the composer works too.</p>
      {/each}
    </div>
  {/if}
</div>

<style>
  .dcard { border-bottom: 1px solid var(--border); flex: 0 0 auto; }
  .dh { display: flex; align-items: center; gap: var(--space-6); padding: var(--space-10) var(--space-14) var(--space-7); }
  .dh-t { flex: 1; display: flex; align-items: center; gap: var(--space-7); background: none; border: none; padding: 0; font: 750 var(--t-micro) var(--font); letter-spacing: .07em; text-transform: uppercase; color: var(--muted); cursor: pointer; text-align: left; }
  .dh-t:hover { color: var(--text); }
  .dh-n { margin-left: auto; font-size: var(--t-micro); font-weight: 600; letter-spacing: 0; text-transform: none; }
  .dh-add { display: flex; background: none; border: none; padding: var(--space-2); color: var(--muted); cursor: pointer; border-radius: var(--radius-5); }
  .dh-add:hover { color: var(--text); background: var(--hover); }
  .form { display: flex; flex-direction: column; gap: var(--space-6); padding: 0 var(--space-14) var(--space-10); }
  .in { width: 100%; box-sizing: border-box; padding: var(--space-5) var(--space-8); border: 1px solid var(--border); border-radius: var(--radius-7); background: var(--bg); color: var(--text); font: inherit; font-size: var(--t-meta); resize: vertical; }
  .row { display: flex; gap: var(--space-6); }
  .times { width: 80px; }
  .btn { flex: 1; padding: var(--space-5) var(--space-10); border: 1px solid var(--accent); border-radius: var(--radius-7); background: var(--accent); color: var(--accent-fg); font-size: var(--t-meta); font-weight: 600; cursor: pointer; }
  .btn:disabled { opacity: .5; cursor: default; }
  .db { padding: var(--space-2) var(--space-14) var(--space-11); font-size: var(--t-meta); }
  .task { padding: var(--space-5) 0; border-top: 1px solid var(--border); }
  .task:first-child { border-top: none; }
  .task.paused { opacity: .65; }
  .line { display: flex; align-items: center; gap: var(--space-6); color: var(--text); }
  .lbl { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
  .st { margin-left: auto; flex: 0 0 auto; color: var(--muted); font-size: var(--t-micro); font-variant-numeric: tabular-nums; }
  .pr { color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin: var(--space-2) 0; }
  .acts { display: flex; align-items: center; gap: var(--space-8); }
  .acts button { background: none; border: none; padding: 0; color: var(--accent-d); font-size: var(--t-micro); cursor: pointer; }
  .acts button:disabled { opacity: .5; cursor: default; }
  .by { margin-left: auto; color: var(--muted); font-size: var(--t-micro); }
  .empty { margin: 0; color: var(--muted); font-size: var(--t-micro); }
  .err { margin: 0 var(--space-14) var(--space-8); color: var(--danger); font-size: var(--t-micro); }
</style>
