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
<label class="dg-instr">
  <span>Custom instructions</span>
  <textarea class="cmd-input dg-ta" spellcheck="false" rows="5" maxlength="4000"
            placeholder="e.g. Write in French. Group the summary by project. Skip sessions about hooked itself."
            value={settings.digest?.instructions ?? ''}
            onchange={(e) => updateSettings({ digest: { ...settings.digest, instructions: e.currentTarget.value } })}></textarea>
</label>
<p class="hint" style="margin:var(--space-4) 0 0">Added to the digest prompt after the built-in rules. Use it for language, focus or tone. The output format stays fixed.</p>
<p class="hint" style="margin:var(--space-12) 0 0">A cheaper model (e.g. <code>haiku</code>/<code>sonnet</code>) keeps daily cost low on busy days. It applies when Claude Code runs the call; pi uses its default model.</p>

<style>
  .dg-instr { display: flex; flex-direction: column; gap: var(--space-6); margin-top: var(--space-14); font-size: var(--t-ui); color: var(--muted); }
  .dg-ta { width: 100%; box-sizing: border-box; resize: vertical; line-height: 1.45; }
</style>
