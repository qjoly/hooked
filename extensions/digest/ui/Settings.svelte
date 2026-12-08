<script>
  // The Digest extension's settings section: settings.json's `digest` block (auto, hour, provider,
  // model, instructions), read by the scheduler at each tick.
  import { settings, updateSettings, data, jget } from '@hooked/ext/ui';

  const dg = $derived(settings.digest || {});
  const save = (patch) => updateSettings({ digest: { ...settings.digest, ...patch } });

  // Providers that can run a utility call (server/oneShot.js). A hidden one stays listed when it is
  // the current choice, so the select never loses it.
  const list = $derived((data.providerList || []).filter((p) => p.oneShot && (p.mode !== 'off' || p.id === dg.provider)));
  const label = (id) => (data.providerList || []).find((p) => p.id === id)?.label || id;
  // The provider that runs the digest: its own choice, else the utility provider, else the first
  // that can (the server's order).
  const effective = $derived(dg.provider || settings.utilityProvider || list.find((p) => p.mode !== 'off')?.id || '');

  // The models of that provider (/api/provider-options), for the model picker.
  let models = $state([]);
  $effect(() => {
    const id = effective;
    models = [];
    if (!id) return;
    let alive = true;
    jget('/api/provider-options?provider=' + encodeURIComponent(id))
      .then((o) => { if (alive) models = (o.models || []).map((m) => [m.name, m.label || m.name]); })
      .catch(() => {});
    return () => { alive = false; };
  });
  // The current value stays displayable while the list loads, or once it no longer holds it.
  const modelOpts = $derived(dg.model && !models.some(([v]) => v === dg.model) ? [[dg.model, dg.model], ...models] : models);
</script>

<h2>Daily digest</h2>
<p class="hint">Generate an AI recap of the previous day's sessions each morning. See the <strong>Digest</strong> tab. Manual generation from the tab always works, even with auto off.</p>
<label class="check">
  <input type="checkbox" checked={dg.auto ?? true}
         onchange={(e) => save({ auto: e.currentTarget.checked })} />
  <span>Generate yesterday's digest automatically each day</span>
</label>
<div class="cmd-row" style="margin-top:var(--space-6)">
  <label class="dg-field">At
    <select class="dg-sel" value={String(dg.hour ?? 7)} disabled={!(dg.auto ?? true)}
            onchange={(e) => save({ hour: parseInt(e.currentTarget.value, 10) })}>
      {#each Array.from({ length: 24 }, (_, h) => h) as h}<option value={String(h)}>{String(h).padStart(2, '0')}:00</option>{/each}
    </select>
    local time
  </label>
</div>
<div class="cmd-row" style="margin-top:var(--space-6)">
  <label class="dg-field">Provider
    <select class="dg-sel" value={dg.provider ?? ''}
            onchange={(e) => save({ provider: e.currentTarget.value, model: '' })}>
      <option value="">Utility provider{effective && !dg.provider ? ` (${label(effective)})` : ''}</option>
      {#each list as p (p.id)}<option value={p.id}>{p.label}{p.mode === 'off' ? ' (hidden)' : ''}</option>{/each}
    </select>
  </label>
  <label class="dg-field">Model
    <select class="dg-sel" value={dg.model ?? ''}
            onchange={(e) => save({ model: e.currentTarget.value })}>
      <option value="">Provider default</option>
      {#each modelOpts as [v, l] (v)}<option value={v}>{l}</option>{/each}
    </select>
  </label>
</div>
<p class="hint" style="margin:var(--space-4) 0 0">The utility provider is set in Settings → Providers. If the chosen provider cannot run the call, the next one that can takes over. A cheaper model keeps the daily cost low on busy days.</p>
<label class="dg-instr">
  <span>Custom instructions</span>
  <textarea class="cmd-input dg-ta" spellcheck="false" rows="5" maxlength="4000"
            placeholder="e.g. Write in French. Group the summary by project. Skip sessions about hooked itself."
            value={dg.instructions ?? ''}
            onchange={(e) => save({ instructions: e.currentTarget.value })}></textarea>
</label>
<p class="hint" style="margin:var(--space-4) 0 0">Added to the digest prompt after the built-in rules. Use it for language, focus or tone. The output format stays fixed.</p>

<style>
  .dg-instr { display: flex; flex-direction: column; gap: var(--space-6); margin-top: var(--space-14); font-size: var(--t-ui); color: var(--muted); }
  .dg-ta { width: 100%; box-sizing: border-box; resize: vertical; line-height: 1.45; }
</style>
