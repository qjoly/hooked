<script>
  import { getLearning, getLearnedSkill, learningOp } from './api.js';
  import { data, sessionTitle } from '#lib/state.svelte.js';
  import { ago } from '#lib/format.js';
  import { TURN_INTERVAL, TOOL_INTERVAL } from '../lib/learning.js';
  import Icon from '#lib/components/Icon.svelte';

  let lib = $state(null);
  let error = $state('');
  let selected = $state(null);   // skill name
  let skill = $state(null);      // { name, raw, history }
  let busy = $state(false);
  let notice = $state('');
  let reviewId = $state('');
  let focus = $state('');

  async function load() {
    try { lib = await getLearning(); error = ''; } catch (e) { error = e.message; }
  }
  $effect(() => {
    load();
    const t = setInterval(load, 10000);
    return () => clearInterval(t);
  });

  async function open(name) {
    selected = name;
    notice = '';
    try { skill = await getLearnedSkill(name); } catch (e) { skill = null; notice = e.message; }
  }

  async function act(op, extra, done) {
    busy = true;
    notice = '';
    const r = await learningOp(op, extra);
    busy = false;
    if (!r.ok) notice = r.data?.error || 'HTTP ' + r.status;
    else done?.(r.data);
    await load();
    if (selected) await open(selected).catch(() => {});
  }

  const titleOf = (id) => {
    const s = data.sessions.find((x) => x.id === id);
    return s ? sessionTitle(s) : id.slice(0, 8);
  };
  const current = $derived(lib ? [...lib.skills, ...lib.archived].find((s) => s.name === selected) : null);
  const summary = (r) => r.error ? r.error
    : r.applied.length ? r.applied.map((a) => `${a.op} ${a.name}`).join(', ')
    : 'nothing to keep';

  function review() {
    act('review', { id: reviewId, focus }, (d) => { notice = 'Review done: ' + summary(d.review) + '.'; focus = ''; });
  }
</script>

<div class="lr">
  <aside class="lr-list">
    <header class="lr-head">
      <h1>Learning <span class="count">{lib ? lib.skills.length : ''}</span></h1>
    </header>

    {#if error}
      <p class="empty">Could not load the library: {error}</p>
    {:else if !lib}
      <p class="empty">Loading…</p>
    {:else}
      {#if !lib.skills.length}
        <p class="empty">No learned skill yet. A driven session is reviewed every {TURN_INTERVAL} turns or {TOOL_INTERVAL} tool steps.</p>
      {:else}
        <ul>
          {#each lib.skills as s (s.name)}
            <li>
              <button class="item" class:on={selected === s.name} onclick={() => open(s.name)}>
                <span class="row">
                  <span class="name">{s.name}</span>
                  {#if s.locked}<Icon name="lock" size={12} />{/if}
                </span>
                <span class="meta">{s.description}</span>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
      {#if lib.archived.length}
        <h3 class="sub">Archived</h3>
        <ul>
          {#each lib.archived as s (s.name)}
            <li>
              <button class="item off" class:on={selected === s.name} onclick={() => open(s.name)}>
                <span class="name">{s.name}</span>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    {/if}
  </aside>

  <section class="lr-detail">
    <div class="block">
      <h3>Review a live session now</h3>
      {#if lib?.live?.length}
        <div class="rv">
          <select class="lf-input" bind:value={reviewId}>
            <option value="">Pick a session…</option>
            {#each lib.live as l (l.id)}
              <option value={l.id}>{titleOf(l.id)} · {l.turns} turns, {l.toolIters} tool steps{l.running ? ' · reviewing' : ''}</option>
            {/each}
          </select>
          <input class="lf-input" placeholder="Focus (optional)" bind:value={focus} />
          <button class="btn primary" disabled={busy || !reviewId} onclick={review}>Review</button>
        </div>
      {:else}
        <p class="hint">No Claude session driven by hooked is running.</p>
      {/if}
      {#if notice}<p class="hint">{notice}</p>{/if}
      {#if lib}<p class="hint">Library: <code>{lib.dir}</code>. Loaded as <code>hooked-learned:&lt;name&gt;</code> by sessions launched or resumed while this module is on.</p>{/if}
    </div>

    {#if selected && skill}
      <div class="block">
        <header class="d-head">
          <h2>{selected}</h2>
          <div class="actions">
            {#if current?.archived}
              <button class="btn" disabled={busy} onclick={() => act('restore', { name: selected })}>Restore</button>
              <button class="btn danger" disabled={busy} onclick={() => confirm(`Delete ${selected} for good?`) && act('delete', { name: selected }, () => { selected = null; skill = null; })}>Delete</button>
            {:else}
              <button class="btn" disabled={busy} onclick={() => act(current?.locked ? 'unlock' : 'lock', { name: selected })}
                      title="A locked skill is never changed by a review">{current?.locked ? 'Unlock' : 'Lock'}</button>
              <button class="btn" disabled={busy} onclick={() => act('archive', { name: selected })}>Archive</button>
            {/if}
          </div>
        </header>
        <pre class="md">{skill.raw}</pre>
        {#if skill.history.length}
          <h3>History</h3>
          <ul class="hist">
            {#each skill.history as e (e.id)}
              <li>
                <span class="at" title={e.ts}>{ago(e.ts)}</span>
                <span class="op">{e.op}</span>
                <span class="why">{e.reason || ''}{#if e.session} · <a href="/session/{e.session}">{titleOf(e.session)}</a>{/if}</span>
                {#if !current?.archived && ['create', 'update', 'revert'].includes(e.op)}
                  <button class="btn sm" disabled={busy} onclick={() => confirm('Revert this change?') && act('revert', { entry: e.id })}>Revert</button>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    {/if}

    {#if lib?.reviews?.length}
      <div class="block">
        <h3>Recent reviews</h3>
        <ul class="hist">
          {#each lib.reviews as r (r.id)}
            <li>
              <span class="at" title={r.startedAt}>{ago(r.startedAt)}</span>
              <span class="op">{r.trigger}</span>
              <span class="why" class:err={!!r.error}>
                <a href="/session/{r.session}">{titleOf(r.session)}</a> · {summary(r)}{#if r.rejected?.length} · {r.rejected.length} rejected{/if}{#if r.costUsd} · ${r.costUsd.toFixed(3)}{/if}{#if r.turns} · {r.turns} turn{r.turns > 1 ? 's' : ''}{/if}
              </span>
            </li>
          {/each}
        </ul>
      </div>
    {/if}
  </section>
</div>

<style>
  .lr { flex: 1 1 auto; min-height: 0; display: grid; grid-template-columns: minmax(280px, 380px) 1fr; }
  .lr-list { min-height: 0; overflow-y: auto; border-right: 1px solid var(--border); background: var(--bg2); }
  .lr-head { position: sticky; top: 0; z-index: 1; padding: 18px 16px 12px; background: var(--bg2); border-bottom: 1px solid var(--border); }
  h1 { margin: 0; font-size: var(--t-head); line-height: var(--lh-head); letter-spacing: -.01em; }
  .count { color: var(--muted); font-size: var(--t-body); font-weight: 600; }
  ul { list-style: none; margin: 0; padding: 6px; }
  .item { width: 100%; display: flex; flex-direction: column; gap: 4px; padding: 9px 10px; border: none; border-radius: 8px; background: none; color: var(--text); text-align: left; cursor: pointer; }
  .item:hover { background: rgba(var(--ink-rgb), .05); }
  .item.on { background: color-mix(in srgb, var(--accent) 14%, transparent); }
  .item.off { opacity: .6; }
  .row { display: flex; align-items: center; gap: 8px; }
  .name { flex: 1; min-width: 0; font-weight: 600; font-size: var(--t-body); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .meta { color: var(--muted); font-size: var(--t-ui); line-height: 1.4; }
  .sub { padding: 12px 16px 0; }

  .lr-detail { min-height: 0; overflow-y: auto; padding: 24px 32px 80px; }
  .block { max-width: 820px; margin-bottom: 28px; }
  .rv { display: flex; gap: 8px; flex-wrap: wrap; }
  .rv select { flex: 2 1 260px; }
  .rv input { flex: 1 1 180px; }
  .d-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding-bottom: 12px; border-bottom: 1px solid var(--border); }
  h2 { margin: 0; font-size: var(--t-title); overflow-wrap: anywhere; }
  h3 { margin: 0 0 8px; font-size: var(--t-meta); font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; }
  .actions { display: flex; gap: 8px; }
  .btn { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg2); color: var(--text); font-size: var(--t-ui); font-weight: 600; cursor: pointer; }
  .btn.sm { padding: 2px 8px; }
  .btn:hover:not(:disabled) { border-color: var(--accent); }
  .btn:disabled { opacity: .5; cursor: default; }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
  .btn.danger:hover:not(:disabled) { border-color: var(--danger); color: var(--danger); }
  .md { margin: 14px 0 20px; padding: 14px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg2); font-family: var(--mono); font-size: var(--t-ui); white-space: pre-wrap; overflow-wrap: anywhere; }
  .hist { padding: 0; }
  .hist li { display: flex; align-items: center; gap: 10px; padding: 7px 0; border-bottom: 1px solid var(--border); font-size: var(--t-ui); }
  .at { min-width: 80px; color: var(--muted); }
  .op { min-width: 60px; font-weight: 600; }
  .why { flex: 1; min-width: 0; color: var(--muted); overflow-wrap: anywhere; }
  .why.err { color: var(--danger); }
  .why a { color: var(--accent); }
  .hint { margin: 8px 0 0; color: var(--muted); font-size: var(--t-ui); line-height: 1.5; }
  .empty { color: var(--muted); text-align: center; padding: 40px 16px; }

  @media (max-width: 760px) {
    .lr { grid-template-columns: 1fr; grid-template-rows: minmax(0, 40%) 1fr; }
    .lr-list { border-right: none; border-bottom: 1px solid var(--border); }
    .lr-detail { padding: 18px 16px 60px; }
  }
</style>
