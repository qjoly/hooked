<script>
  // The Digest extension's settings section: settings.json's `digest` block (auto, hour, model),
  // read by the scheduler at each tick.
  import { settings, updateSettings } from '@hooked/ext/ui';
</script>

<h2>Daily digest</h2>
<p class="hint">Generate an AI recap of the previous day's sessions each morning — see the <strong>Digest</strong> tab. Runs a background call on the utility model (Settings → Providers). Manual generation from the tab always works, even with auto off.</p>
<label class="check">
  <input type="checkbox" checked={settings.digest?.auto ?? true}
         onchange={(e) => updateSettings({ digest: { ...settings.digest, auto: e.currentTarget.checked } })} />
  <span>Generate yesterday's digest automatically each day</span>
</label>
<div class="cmd-row" style="margin-top:var(--space-6)">
  <label class="dg-field">At
    <select class="dg-sel" value={String(settings.digest?.hour ?? 7)} disabled={!(settings.digest?.auto ?? true)}
            onchange={(e) => updateSettings({ digest: { ...settings.digest, hour: parseInt(e.currentTarget.value, 10) } })}>
      {#each Array.from({ length: 24 }, (_, h) => h) as h}<option value={String(h)}>{String(h).padStart(2, '0')}:00</option>{/each}
    </select>
    local time
  </label>
  <label class="dg-field">Model
    <select class="dg-sel" value={settings.digest?.model ?? ''}
            onchange={(e) => updateSettings({ digest: { ...settings.digest, model: e.currentTarget.value } })}>
      <option value="">Inherit (your default)</option>
      <option value="haiku">haiku</option>
      <option value="sonnet">sonnet</option>
      <option value="opus">opus</option>
    </select>
  </label>
</div>
<p class="hint" style="margin:var(--space-12) 0 0">A cheaper model (e.g. <code>haiku</code>/<code>sonnet</code>) keeps daily cost low on busy days. It applies when Claude Code runs the call; pi uses its default model.</p>
