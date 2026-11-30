<script>
  // The Digest extension's page: the digest of a day, the history, and "Generate" (/api/digest).
  import { onMount } from 'svelte';
  import { jget, jpost, data, liveTick, fmtCost, prLabel, issueLabel, Markdown } from '@hooked/ext/ui';

  const getDigests = () => jget('/api/digest');
  const getDigest = (d) => jget('/api/digest?date=' + encodeURIComponent(d));
  const generateDigest = (d, force) => jpost('/api/digest', { date: d, force: !!force });

  let index = $state(null);   // { digests:[{date,status,...}], latest, yesterday }
  let date = $state('');
  let digest = $state(null);  // current day's digest object
  let busy = $state(false);

  async function loadIndex() { try { index = await getDigests(); } catch (_) {} }
  async function loadDigest(d) { if (!d) return; try { digest = await getDigest(d); } catch (_) {} }

  onMount(async () => {
    await loadIndex();
    date = index?.latest || index?.yesterday || '';
  });

  // Selecting a date (picker or history) reloads that digest.
  $effect(() => { const d = date; if (d) loadDigest(d); });
  // Keep the history index fresh on the live tick (so the scheduler's morning run shows up).
  $effect(() => { liveTick(); loadIndex(); });
  // Poll while a generation is in flight.
  $effect(() => {
    if (digest?.status === 'running') {
      const t = setTimeout(() => loadDigest(date), 3000);
      return () => clearTimeout(t);
    }
  });

  async function generate(force = false) {
    if (!date || busy) return;
    busy = true;
    try {
      const r = await generateDigest(date, force);
      if (r.ok) { digest = r.data.digest; loadIndex(); }
    } finally { busy = false; }
  }

  const ready = $derived(digest && (digest.status === 'done' || digest.status === 'partial'));
  const sessions = $derived(ready ? (digest.sessions || []) : []);
  // Open questions are live state, not history: the stored list is what was pending when the digest
  // was generated. Keep only the ones the session still has open, so an answered question stops
  // asking for attention.
  const pending = $derived.by(() => {
    if (!ready) return [];
    const stillOpen = new Set(data.sessions.filter((s) => s.hasQuestion).map((s) => s.id));
    return (digest.pending || []).filter((p) => stillOpen.has(p.id));
  });
  const blockers = $derived(ready ? (digest.blockers || []) : []);
  const highlights = $derived(ready ? (digest.highlights || []) : []);
  const totals = $derived(digest?.totals || null);
  const toolList = (t) => Object.entries(t || {}).sort((a, b) => b[1] - a[1]);

  // statusKind → CSS class; colour lives in the stylesheet (.k-<kind>).
  const kindClass = (k) => `k-${k || 'in-progress'}`;
</script>

<!-- The digest manages its own two-pane layout and inner scroll (`.digest { height:100% }`). -->
<div class="page-fill">

<div class="digest">
  <aside class="hist">
    <div class="hist-head">History</div>
    {#if index?.digests?.length}
      <ul>
        {#each index.digests as d (d.date)}
          <li>
            <button class="hist-item" class:active={d.date === date} onclick={() => (date = d.date)}>
              <span class="hi-date">{d.date}</span>
              {#if d.status === 'running'}<span class="hi-badge run">…</span>
              {:else if d.status === 'partial'}<span class="hi-badge warn">partial</span>
              {:else if d.status === 'error'}<span class="hi-badge err">error</span>
              {:else if d.totals}<span class="hi-badge">{d.totals.sessions}</span>{/if}
            </button>
          </li>
        {/each}
      </ul>
    {:else}
      <div class="hist-empty">No digests yet.</div>
    {/if}
  </aside>

  <main class="body">
    <header class="bar">
      <h2>Daily Digest</h2>
      <input type="date" bind:value={date} max={index?.yesterday} class="date-in" />
      <div class="spacer"></div>
      {#if ready}
        <button class="btn" onclick={() => generate(true)} disabled={busy}>Regenerate</button>
      {:else}
        <button class="btn primary" onclick={() => generate(false)} disabled={busy || !date}>Generate</button>
      {/if}
    </header>

    {#if !digest}
      <div class="state">Loading…</div>
    {:else if digest.status === 'running' || busy}
      <div class="state"><span class="spin"></span> Generating the digest for {date}… the model is analyzing the day's sessions.</div>
    {:else if digest.status === 'absent'}
      <div class="state">No digest for <b>{date}</b> yet. Click <b>Generate</b> to have the model analyze that day.</div>
    {:else if digest.status === 'error'}
      <div class="state err">Generation failed: {digest.error || 'unknown error'}. <button class="link" onclick={() => generate(true)}>Retry</button></div>
    {:else if ready}
      {#if digest.status === 'partial'}
        <div class="notice">The AI summary couldn't be produced ({digest.aiError || 'claude -p error'}), but the day's data is shown below.</div>
      {/if}

      {#if totals}
        <div class="kpis">
          <span class="kpi"><b>{totals.sessions}</b> session{totals.sessions === 1 ? '' : 's'}</span>
          <span class="dotsep"></span>
          <span class="kpi"><b>{totals.turns}</b> turns</span>
          <span class="dotsep"></span>
          <span class="kpi"><b>{totals.prompts}</b> prompts</span>
          <span class="dotsep"></span>
          <span class="kpi"><b>{fmtCost(totals.cost)}</b> est. cost</span>
        </div>
      {/if}

      <!-- HERO: highlights are the main part of the show. -->
      {#if highlights.length}
        <section class="hero">
          <div class="hero-eyebrow">Highlights</div>
          <ul class="hero-list">
            {#each highlights as h}<li>{h}</li>{/each}
          </ul>
        </section>
      {:else if digest.summary}
        <section class="hero"><div class="hero-summary"><Markdown text={digest.summary} /></div></section>
      {/if}

      <!-- Full recap: secondary, collapsed (the highlights already lead). -->
      {#if digest.summary && highlights.length}
        <details class="recap">
          <summary><span class="caret">›</span> Show full recap</summary>
          <div class="recap-body"><Markdown text={digest.summary} /></div>
        </details>
      {/if}

      {#if blockers.length || pending.length}
        <section class="card pending">
          <h3>Needs attention</h3>
          {#if blockers.length}
            <ul class="hl">{#each blockers as b}<li class="blocker">{b}</li>{/each}</ul>
          {/if}
          {#if pending.length}
            <ul class="pend">
              {#each pending as p (p.id + p.text)}
                <li><span class="pk q">{p.kind}</span> <a href={p.link} data-session-link class="slink">{p.title}</a> — {p.text}</li>
              {/each}
            </ul>
          {/if}
        </section>
      {/if}

      <!-- Compact session-status list; each row expands to the full per-session recap. -->
      <section class="sessions">
        <h3>{sessions.length} session{sessions.length === 1 ? '' : 's'}</h3>
        {#if digest.truncated}<div class="notice small">Showing the busiest {sessions.length} sessions of the day.</div>{/if}
        {#each sessions as s (s.id)}
          <details class="srow">
            <summary class="srow-sum">
              <span class="dot {kindClass(s.statusKind)}"></span>
              <span class="srow-main">
                <span class="srow-title">{s.title || '(untitled)'}</span>
                <span class="srow-sub">
                  {#if s.projectName}<span class="chip">{s.projectName}</span>{/if}
                  {#if s.gitBranch}<span class="chip br">{s.gitBranch}</span>{/if}
                  {#each s.tags as t}<span class="chip tag">{t}</span>{/each}
                </span>
              </span>
              {#if s.status}<span class="srow-status {kindClass(s.statusKind)}">{s.status}</span>{/if}
              <span class="caret">›</span>
            </summary>
            <div class="srow-body">
              {#if s.accomplished}<p class="sc-acc">{s.accomplished}</p>{/if}
              {#if s.pending}<p class="sc-pend"><span class="pk">pending</span> {s.pending}</p>{/if}
              {#if s.pendingQuestion?.length}
                <p class="sc-pend"><span class="pk q">open question</span> {s.pendingQuestion.join(' · ')}</p>
              {/if}
              {#if toolList(s.tools).length}
                <div class="tools">{#each toolList(s.tools) as [n, c]}<span class="tchip">{n}<i>{c}</i></span>{/each}</div>
              {/if}
              <div class="srow-foot">
                {#each s.prLinks as l}<a href={l} target="_blank" rel="noopener noreferrer" class="ext pr">{prLabel(l)}</a>{/each}
                {#each s.issueLinks as l}<a href={l} target="_blank" rel="noopener noreferrer" class="ext iss">{issueLabel(l)}</a>{/each}
                <a href={s.link} data-session-link class="ext open">Open session →</a>
              </div>
            </div>
          </details>
        {/each}
      </section>
    {/if}
  </main>
</div>
</div>

<style>
  .page-fill { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
  .page-fill > :global(*) { flex: 1 1 auto; min-height: 0; }
  .digest { display: flex; height: 100%; min-height: 0; }
  .hist {
    width: 200px; flex: 0 0 auto; border-right: 1px solid var(--border);
    overflow-y: auto; padding: var(--space-14) var(--space-8); background: var(--bg2);
  }
  .hist-head { font-size: var(--t-micro); font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); padding: 0 var(--space-6) var(--space-8); }
  .hist ul { list-style: none; margin: 0; padding: 0; }
  .hist-item {
    width: 100%; display: flex; align-items: center; justify-content: space-between; gap: var(--space-6);
    padding: var(--space-7) var(--space-8); border: none; background: transparent; color: var(--text); cursor: pointer;
    border-radius: var(--radius-8); font-size: var(--t-ui); text-align: left; font-variant-numeric: tabular-nums;
  }
  .hist-item:hover { background: var(--hover); }
  .hist-item.active { background: var(--accent-soft); color: var(--accent); }
  .hi-badge { font-size: var(--t-micro); min-width: 18px; text-align: center; padding: 1px var(--space-6); border-radius: var(--radius-pill); background: var(--chip); color: var(--muted); }
  .hi-badge.run { background: var(--accent-soft); color: var(--accent); }
  .hi-badge.warn { background: color-mix(in srgb, var(--warn) 20%, transparent); color: var(--warn); }
  .hi-badge.err { background: color-mix(in srgb, var(--danger) 20%, transparent); color: var(--danger); }
  .hist-empty { color: var(--muted); font-size: var(--t-ui); padding: var(--space-6); }

  .body { flex: 1 1 auto; min-width: 0; overflow-y: auto; padding: var(--space-18) var(--space-22) var(--space-60); }
  .bar { display: flex; align-items: center; gap: var(--space-12); margin-bottom: var(--space-16); }
  .bar h2 { margin: 0; font-size: var(--t-head); line-height: var(--lh-head); }
  .spacer { flex: 1 1 auto; }
  .date-in {
    font: inherit; font-size: var(--t-ui); padding: var(--space-5) var(--space-8); border: 1px solid var(--border2, var(--border));
    border-radius: var(--radius-8); background: var(--card); color: var(--text);
  }
  .btn {
    font: inherit; font-size: var(--t-ui); padding: var(--space-6) var(--space-14); border-radius: var(--radius-8); cursor: pointer;
    border: 1px solid var(--border2, var(--border)); background: var(--card); color: var(--text);
  }
  .btn:hover:not(:disabled) { background: var(--hover); }
  .btn.primary { background: var(--accent); color: var(--accent-fg); border-color: transparent; }
  .btn:disabled { opacity: .5; cursor: default; }

  .state { color: var(--muted); font-size: var(--t-body); padding: var(--space-32) var(--space-4); display: flex; align-items: center; gap: var(--space-10); }
  .state.err { color: var(--danger); }
  .link { background: none; border: none; color: var(--accent); cursor: pointer; font: inherit; text-decoration: underline; padding: 0; }
  .spin { width: 15px; height: 15px; border: 2px solid var(--accent-soft); border-top-color: var(--accent); border-radius: var(--radius-round); animation: sp .7s linear infinite; }
  @keyframes sp { to { transform: rotate(360deg); } }

  .notice { background: color-mix(in srgb, var(--warn) 12%, transparent); color: var(--warn); border-radius: var(--radius-8); padding: var(--space-8) var(--space-12); font-size: var(--t-ui); margin-bottom: var(--space-14); }
  .notice.small { font-size: var(--t-meta); padding: var(--space-5) var(--space-10); }

  /* Compact KPI strip — context, not headline. */
  .kpis { display: flex; align-items: center; gap: var(--space-10); flex-wrap: wrap; margin-bottom: var(--space-18); color: var(--muted); font-size: var(--t-ui); }
  .kpi b { color: var(--text); font-size: var(--t-title); line-height: var(--lh-title); font-variant-numeric: tabular-nums; margin-right: var(--space-3); }
  .dotsep { width: 3px; height: 3px; border-radius: var(--radius-round); background: var(--border2, var(--border)); }

  /* HERO — highlights lead the page. */
  .hero {
    background: linear-gradient(180deg, var(--accent-soft), color-mix(in srgb, var(--accent-soft) 30%, var(--card)));
    border: 1px solid color-mix(in srgb, var(--accent) 25%, var(--border));
    border-radius: var(--radius-16); padding: var(--space-18) var(--space-22); margin-bottom: var(--space-16);
  }
  .hero-eyebrow { font-size: var(--t-micro); font-weight: 700; text-transform: uppercase; letter-spacing: .06em; color: var(--accent); margin-bottom: var(--space-10); }
  .hero-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: var(--space-9); }
  .hero-list li { position: relative; padding-left: var(--space-22); font-size: var(--t-title); line-height: 1.45; }
  .hero-list li::before { content: '★'; position: absolute; left: 0; top: 1px; font-size: var(--t-meta); color: var(--accent); }
  .hero-summary { font-size: var(--t-title); line-height: 1.6; }

  /* Full recap — collapsed disclosure. */
  .recap { margin-bottom: var(--space-16); }
  .recap > summary {
    list-style: none; cursor: pointer; display: inline-flex; align-items: center; gap: var(--space-6);
    font-size: var(--t-ui); color: var(--muted); user-select: none; padding: var(--space-4) 0;
  }
  .recap > summary::-webkit-details-marker { display: none; }
  .recap > summary:hover { color: var(--text); }
  .recap-body {
    margin-top: var(--space-8); font-size: var(--t-title); line-height: 1.6;
    background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-12); padding: var(--space-14) var(--space-18);
  }
  .caret { display: inline-block; transition: transform .15s ease; color: var(--muted); font-size: var(--t-body); }
  details[open] > summary .caret { transform: rotate(90deg); }

  .card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-12); padding: var(--space-14) var(--space-18); margin-bottom: var(--space-16); }
  .card h3 { margin: 0 0 var(--space-8); font-size: var(--t-ui); text-transform: uppercase; letter-spacing: .03em; color: var(--muted); }
  .hl { margin: 0; padding-left: var(--space-20); }
  .hl li { margin: var(--space-3) 0; }
  .hl li.blocker { color: var(--danger); }
  .pending { border-color: color-mix(in srgb, var(--warn) 40%, var(--border)); }
  .pend { list-style: none; margin: var(--space-6) 0 0; padding: 0; }
  .pend li { margin: var(--space-5) 0; font-size: var(--t-body); }
  .pk { font-size: var(--t-micro); font-weight: 700; text-transform: uppercase; background: color-mix(in srgb, var(--warn) 18%, transparent); color: var(--warn); border-radius: var(--radius-5); padding: 1px var(--space-6); margin-right: var(--space-4); }
  .pk.q { background: var(--accent-soft); color: var(--accent); }

  .sessions h3 { font-size: var(--t-ui); text-transform: uppercase; letter-spacing: .03em; color: var(--muted); margin: var(--space-4) 0 var(--space-12); }

  /* Compact status rows — a scannable list; click to expand the full per-session recap. */
  .srow { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-10); margin-bottom: var(--space-8); }
  .srow[open] { border-color: var(--border2, var(--border)); }
  .srow-sum {
    list-style: none; cursor: pointer; display: flex; align-items: center; gap: var(--space-10);
    padding: var(--space-11) var(--space-14); user-select: none; border-radius: var(--radius-10);
  }
  .srow-sum::-webkit-details-marker { display: none; }
  .srow-sum:hover { background: var(--hover); }
  .dot { flex: 0 0 auto; width: 9px; height: 9px; border-radius: var(--radius-round); background: var(--dot, var(--muted)); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dot, var(--muted)) 18%, transparent); }
  .srow-main { flex: 1 1 auto; min-width: 0; display: flex; align-items: baseline; gap: var(--space-8); flex-wrap: wrap; }
  .srow-title { font-size: var(--t-body); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
  .srow-sub { display: flex; gap: var(--space-5); flex-wrap: wrap; }
  .srow-status { flex: 0 0 auto; font-size: var(--t-ui); font-weight: 600; color: var(--dot, var(--muted)); white-space: nowrap; }
  .srow .caret { margin-left: var(--space-2); }

  /* statusKind → dot / status-text colour. */
  .k-shipped     { --dot: var(--success); }
  .k-in-review   { --dot: #c27a12; }
  .k-blocked     { --dot: var(--danger); }
  .k-question    { --dot: var(--accent); }
  .k-in-progress { --dot: var(--muted); }
  .k-done        { --dot: color-mix(in srgb, var(--success) 70%, var(--muted)); }

  .srow-body { padding: 0 var(--space-14) var(--space-13) var(--space-33); }
  .sc-acc { margin: var(--space-2) 0 var(--space-6); font-size: var(--t-body); line-height: 1.5; }
  .sc-pend { margin: var(--space-4) 0; font-size: var(--t-ui); color: var(--muted); }
  .chip { font-size: var(--t-micro); background: var(--chip); color: var(--muted); border-radius: var(--radius-6); padding: var(--space-2) var(--space-7); }
  .chip.br { font-family: var(--mono); }
  .chip.tag { background: var(--accent-soft); color: var(--accent); }
  .tools { display: flex; gap: var(--space-5); flex-wrap: wrap; margin-top: var(--space-8); }
  .tchip { font-size: var(--t-micro); font-family: var(--mono); background: var(--chip); color: var(--muted); border-radius: var(--radius-6); padding: var(--space-2) var(--space-6); }
  .tchip i { font-style: normal; opacity: .7; margin-left: var(--space-3); }
  .srow-foot { display: flex; gap: var(--space-6); flex-wrap: wrap; margin-top: var(--space-10); align-items: center; }
  .ext { font-size: var(--t-meta); text-decoration: none; border-radius: var(--radius-6); padding: var(--space-2) var(--space-8); border: 1px solid var(--border); color: var(--text); }
  .ext:hover { background: var(--hover); }
  .ext.pr { color: var(--success); border-color: color-mix(in srgb, var(--success) 40%, var(--border)); }
  .ext.open { border-color: transparent; color: var(--accent); margin-left: auto; }
  .slink { color: var(--accent); text-decoration: none; }
  .slink:hover { text-decoration: underline; }

  @media (max-width: 720px) {
    .digest { flex-direction: column; }
    .hist { width: auto; border-right: none; border-bottom: 1px solid var(--border); max-height: 130px; }
    .srow-status { max-width: 40%; overflow: hidden; text-overflow: ellipsis; }
  }
</style>
