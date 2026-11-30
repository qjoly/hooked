<script>
  import { onMount } from 'svelte';
  import { settings, updateSettings, jget, jpost, Icon } from '@hooked/ext/ui';

  // The warmup extension's settings section: settings.json's `warmup` block, the plan computed by
  // the server (GET /api/warmup) and "Ping now" (POST /api/warmup).
  // The plan (anchor + the day's windows) is computed server-side and refetched after every edit:
  // the anchor is derived from the working hours, so it must never be guessed twice.
  const DAY_LABELS = [['Mon', 1], ['Tue', 2], ['Wed', 3], ['Thu', 4], ['Fri', 5], ['Sat', 6], ['Sun', 0]];
  let warmupPlan = $state(null);
  let warmupPinging = $state(false);
  let warmupStatusMsg = $state('');
  const wu = $derived(settings.warmup || {});
  async function loadWarmupPlan() {
    try { warmupPlan = await jget('/api/warmup'); } catch (_) {}
  }
  async function saveWarmup(patch) {
    await updateSettings({ warmup: { ...settings.warmup, ...patch } });
    loadWarmupPlan();
  }
  function setSlot(i, edge, value) {
    const slots = (wu.workHours || []).map((s) => [...s]);
    if (!slots[i]) return;
    slots[i][edge] = value;
    if (slots[i][0] >= slots[i][1]) return; // rejected by the server anyway — don't round-trip it
    saveWarmup({ workHours: slots });
  }
  function addSlot() {
    saveWarmup({ workHours: [...(wu.workHours || []), ['14:00', '18:00']] });
  }
  function removeSlot(i) {
    saveWarmup({ workHours: (wu.workHours || []).filter((_, j) => j !== i) });
  }
  function toggleDay(d) {
    const days = new Set(wu.days || []);
    if (days.has(d)) days.delete(d); else days.add(d);
    saveWarmup({ days: [...days].sort() });
  }
  async function pingNow() {
    warmupPinging = true;
    warmupStatusMsg = '';
    const res = await jpost('/api/warmup', {});
    warmupPinging = false;
    const r = res.data?.result;
    warmupStatusMsg = r?.ok
      ? 'Ping sent — the 5h gauge picks up the new window within a minute.'
      : 'Failed: ' + (r?.error || res.data?.error || 'unknown error');
    loadWarmupPlan();
  }
  const fmtWork = (min) => (min % 60 === 0 ? `${min / 60} h` : `${Math.floor(min / 60)} h ${min % 60}`);

  onMount(loadWarmupPlan);
</script>

<h2>5-hour window</h2>
<p class="hint">Claude's usage window is anchored to your <strong>first message</strong> and lasts 5 hours — it is not aligned on round hours, so the first prompt of the day decides where every later boundary, and every fresh budget, falls. hooked opens one with a throwaway <code>claude -p</code> ping before you start, then reopens one whenever a boundary passes while you are away from the keyboard.</p>
<label class="check">
  <input type="checkbox" checked={!!wu.enabled}
         onchange={(e) => saveWarmup({ enabled: e.currentTarget.checked })} />
  <span>Keep a 5-hour window open across my working hours</span>
</label>

<p class="hint" style="margin:var(--space-14) 0 var(--space-6)">Working hours — the anchor is derived from them, so this is the only thing worth tuning.</p>
{#each wu.workHours || [] as slot, i}
  <div class="cmd-row" style="margin-bottom:var(--space-6)">
    <input type="time" class="dg-sel" value={slot[0]} aria-label="Start of working slot"
           onchange={(e) => setSlot(i, 0, e.currentTarget.value)} />
    <span class="status">to</span>
    <input type="time" class="dg-sel" value={slot[1]} aria-label="End of working slot"
           onchange={(e) => setSlot(i, 1, e.currentTarget.value)} />
    {#if (wu.workHours || []).length > 1}
      <button class="rc-rm" onclick={() => removeSlot(i)} title="Remove this slot" aria-label="Remove this slot"><Icon name="close" size={13} /></button>
    {/if}
  </div>
{/each}
<div class="cmd-row">
  <button class="save" onclick={addSlot}>Add a slot</button>
  <div class="wu-days">
    {#each DAY_LABELS as [label, d] (d)}
      <button class="wu-day" class:on={(wu.days || []).includes(d)} onclick={() => toggleDay(d)}>{label}</button>
    {/each}
  </div>
</div>

{#if warmupPlan?.windows?.length}
  <div class="wu-plan">
    <div class="wu-head">First prompt at <strong>{warmupPlan.anchor}</strong> — {warmupPlan.windows.length} window{warmupPlan.windows.length > 1 ? 's' : ''} covering your day</div>
    {#each warmupPlan.windows as w (w.start)}
      <div class="wu-row">
        <span class="wu-span">{w.start} → {w.end}</span>
        <span class="wu-bar"><span class="wu-fill" style="width:{Math.round((w.workMin / 300) * 100)}%"></span></span>
        <span class="wu-work">{fmtWork(w.workMin)}</span>
      </div>
    {/each}
  </div>
{/if}

<div class="cmd-row" style="margin-top:var(--space-12)">
  <label class="dg-field">Ping model
    <select class="dg-sel" value={wu.model ?? 'haiku'}
            onchange={(e) => saveWarmup({ model: e.currentTarget.value })}>
      <option value="haiku">haiku</option>
      <option value="sonnet">sonnet</option>
      <option value="opus">opus</option>
    </select>
  </label>
  <label class="dg-field">Skip above
    <select class="dg-sel" value={String(wu.skipIfWeeklyOver ?? 90)}
            onchange={(e) => saveWarmup({ skipIfWeeklyOver: parseInt(e.currentTarget.value, 10) })}>
      {#each [0, 70, 80, 85, 90, 95] as p}<option value={String(p)}>{p === 0 ? 'never skip' : p + '% weekly'}</option>{/each}
    </select>
  </label>
</div>
<p class="hint" style="margin:var(--space-8) 0 0">The ping has to stay tiny — it spends the very budget it just unlocked. The weekly guard matters more than it looks: once the 7-day budget is the binding limit, opening extra 5-hour windows only helps you exhaust it sooner.</p>

<div class="cmd-row" style="margin-top:var(--space-12)">
  <button class="save" onclick={pingNow} disabled={warmupPinging}>{#if warmupPinging}<Icon name="queued" size={14} /> Pinging…{:else}<Icon name="refresh" size={14} /> Ping now{/if}</button>
  {#if warmupStatusMsg}<span class="status">{warmupStatusMsg}</span>{/if}
</div>
{#if warmupPlan?.decision}
  <p class="hint" style="margin:var(--space-8) 0 0">Scheduler right now: <strong>{warmupPlan.decision.act ? 'ping due' : warmupPlan.decision.reason}</strong>{#if warmupPlan.fiveHour} · window open until {warmupPlan.fiveHour.at} ({warmupPlan.fiveHour.pct}% used){/if}</p>
{/if}

<style>
  .wu-days { display: flex; gap: var(--space-4); margin-left: auto; }
  .wu-day { background: var(--surface); border: 1px solid var(--border); color: var(--muted); border-radius: var(--radius-6); padding: var(--space-5) var(--space-8); font-size: var(--t-meta); font-family: inherit; cursor: pointer; }
  .wu-day.on { border-color: var(--accent); color: var(--text); }
  .wu-plan { margin-top: var(--space-14); background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius-8); padding: var(--space-10) var(--space-12); }
  .wu-head { font-size: var(--t-ui); color: var(--muted); margin-bottom: var(--space-8); }
  .wu-row { display: flex; align-items: center; gap: var(--space-10); padding: var(--space-3) 0; }
  .wu-span { flex: 0 0 auto; width: 110px; font-size: var(--t-ui); font-family: var(--mono, ui-monospace, monospace); }
  .wu-bar { flex: 1; min-width: 0; height: 6px; background: var(--surface); border-radius: var(--radius-3); overflow: hidden; }
  .wu-fill { display: block; height: 100%; background: var(--accent); }
  .wu-work { flex: 0 0 auto; width: 56px; text-align: right; color: var(--muted); font-size: var(--t-meta); }
</style>
