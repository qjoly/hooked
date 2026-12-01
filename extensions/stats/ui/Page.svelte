<script>
  // The Stats extension's page: usage over a range (GET /api/stats) and the account's limits
  // (GET /api/usage, core).
  import { jget, Icon, fmtCost, fmtTokens, shortModel, fmtDuration, ago, lotColor, liveTick, BarChart } from '@hooked/ext/ui';

  const getStats = (r) => jget('/api/stats?range=' + encodeURIComponent(r));
  const getUsage = () => jget('/api/usage');

  const RANGES = [['1', 'Today'], ['7', '7 days'], ['30', '30 days'], ['all', 'All']];
  let range = $state('7');
  let d = $state(null);

  async function load() { try { d = await getStats(range); } catch (_) {} }
  $effect(() => { range; load(); });

  // The Usage block (like /usage): the account's rate limits, the current session's context and
  // effort, the 5 h budget. Independent of the range, refreshed on the live tick so the reset
  // countdowns move. The tick is read before any guard, so the effect tracks it.
  let u = $state(null);
  async function loadUsage() { try { u = await getUsage(); } catch (_) {} }
  $effect(() => { liveTick(); loadUsage(); });

  // largeur de barre bornée [0,100] ; null → 0.
  const barW = (pct) => Math.max(0, Math.min(100, pct || 0));

  const kpis = $derived(d ? [
    [fmtCost(d.totals.cost), 'Estimated cost'],
    [d.totals.sessions, 'Sessions'],
    [d.totals.prompts, 'Prompts'],
    [fmtTokens(d.totals.output), 'Tokens generated'],
    [fmtTokens(d.totals.cacheRead), 'Cache tokens read'],
  ] : []);

  const days = $derived(d ? Object.keys(d.byDay).sort() : []);
  const maxDayCost = $derived(Math.max(1e-6, ...days.map((k) => d.byDay[k].cost)));
  const modelEntries = $derived(d ? Object.entries(d.byModel).map(([k, v]) => [shortModel(k), v.cost]) : []);
  const projectEntries = $derived(d ? Object.entries(d.byProject).map(([k, v]) => [k, v.cost]) : []);
  const toolEntries = $derived(d ? Object.entries(d.byTool).map(([k, v]) => [k, v]) : []);
</script>

<div id="view-stats" class="page-scroll">

<h2 class="usage-title">Usage</h2>
<div class="usage-grid">
  <!-- Account rate limits (5 h / 7 j) — globaux au compte -->
  <div class="card usage-card">
    <h3>Account limits</h3>
    {#if u && u.account}
      {@const a = u.account}
      <div class="ubar-row">
        <div class="ubar-head"><span>5-hour</span><span class="pct">{a.fiveHour?.pct ?? '—'}%</span></div>
        <div class="ubar"><div class="ubar-fill" style="width:{barW(a.fiveHour?.pct)}%"></div></div>
        <div class="ubar-sub">{a.fiveHour?.resetInMin != null ? `resets in ${fmtDuration(a.fiveHour.resetInMin)}` : '—'}</div>
      </div>
      <div class="ubar-row">
        <div class="ubar-head"><span>7-day</span><span class="pct">{a.sevenDay?.pct ?? '—'}%</span></div>
        <div class="ubar"><div class="ubar-fill" style="width:{barW(a.sevenDay?.pct)}%"></div></div>
        <div class="ubar-sub">{a.sevenDay?.resetInMin != null ? `resets in ${fmtDuration(a.sevenDay.resetInMin)}` : '—'}</div>
      </div>
      {#if a.at}<div class="usage-foot">updated {ago(a.at)}</div>{/if}
    {:else if u}
      <div class="empty">No statusline data yet — is <code>statusline-tap.sh</code> configured?</div>
    {:else}
      <div class="empty">Loading usage…</div>
    {/if}
  </div>

  <!-- Session courante (statusline la plus fraîche) : contexte, effort, modèle, fast mode -->
  <div class="card usage-card">
    <h3>Current session</h3>
    {#if u && u.session}
      {@const s = u.session}
      <div class="ubar-row">
        <div class="ubar-head"><span>Context</span><span class="pct">{s.context?.pct ?? '—'}%</span></div>
        <div class="ubar"><div class="ubar-fill" style="width:{barW(s.context?.pct)}%"></div></div>
        <div class="ubar-sub">{s.context?.size ? `of ${fmtTokens(s.context.size)} tokens` : '—'}</div>
      </div>
      <div class="chips">
        <span class="chip">Effort: <b>{s.effort || '—'}</b></span>
        <span class="chip">Model: <b>{s.modelName || shortModel(s.modelId) || '—'}</b></span>
        {#if s.fastMode}<span class="chip fast"><Icon name="fast" size={13} tint={false} /> Fast</span>{/if}
      </div>
    {:else if u}
      <div class="empty">No active session snapshot.</div>
    {:else}
      <div class="empty">Loading usage…</div>
    {/if}
  </div>
</div>

<div class="toolbar">
  <div class="range" id="range">
    {#each RANGES as [r, label]}
      <button class:active={range === r} onclick={() => (range = r)}>{label}</button>
    {/each}
  </div>
</div>

<div class="kpis">
  {#each kpis as [v, l]}
    <div class="kpi"><div class="v">{v}</div><div class="l">{l}</div></div>
  {/each}
</div>

<div class="charts">
  <div class="card chart-card">
    <h3>Cost per day <span class="sub">(estimated)</span></h3>
    <div>
      {#if days.length}
        <div class="daybars">
          {#each days.slice(-30) as k}
            <div class="col" title="{k} · {fmtCost(d.byDay[k].cost)}">
              <div class="b" style="height:{Math.round((d.byDay[k].cost / maxDayCost) * 100)}%"></div>
              <div class="cap">{k.slice(5)}</div>
            </div>
          {/each}
        </div>
      {:else}
        <div class="empty">No data</div>
      {/if}
    </div>
  </div>
  <div class="card chart-card">
    <h3>By model</h3>
    <div><BarChart entries={modelEntries} fmt={fmtCost} /></div>
  </div>
  <div class="card chart-card">
    <h3>By project</h3>
    <div><BarChart entries={projectEntries} fmt={fmtCost} series={lotColor} /></div>
  </div>
  <div class="card chart-card">
    <h3>Most used tools</h3>
    <div><BarChart entries={toolEntries} fmt={(n) => n} /></div>
  </div>
</div>
</div>

<style>
  .page-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; width: 100%; }
  .usage-title { margin: 0 0 var(--space-14); font-size: var(--t-title); line-height: var(--lh-title); }
  .usage-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: var(--space-14); margin-bottom: var(--space-24); }
  .usage-card h3 { margin: 0 0 var(--space-14); font-size: var(--t-body); }
  .usage-card h3 .sub { color: var(--muted); font-weight: 400; font-size: var(--t-meta); }
  .ubar-row { margin-bottom: var(--space-14); }
  .ubar-row:last-child { margin-bottom: 0; }
  .ubar-head { display: flex; justify-content: space-between; font-size: var(--t-ui); margin-bottom: var(--space-6); }
  .ubar-head .pct { font-weight: 700; font-variant-numeric: tabular-nums; }
  .ubar { height: 8px; background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius-6); overflow: hidden; }
  .ubar-fill { height: 100%; background: linear-gradient(90deg, #d2825a, var(--accent)); border-radius: var(--radius-6); transition: width .3s ease; }
  .ubar-sub { color: var(--muted); font-size: var(--t-micro); margin-top: var(--space-5); }
  .usage-foot { color: var(--muted); font-size: var(--t-micro); margin-top: var(--space-12); }
  .chips { display: flex; gap: var(--space-8); flex-wrap: wrap; margin-top: var(--space-4); }
  .chip { background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius-8); padding: var(--space-5) var(--space-10); font-size: var(--t-meta); color: var(--muted); }
  .chip b { color: var(--text); font-weight: 600; }
  .chip.fast { color: var(--accent); border-color: var(--accent); }
  .empty { color: var(--muted); font-size: var(--t-ui); }
  .empty code { font-family: var(--mono); }
</style>
