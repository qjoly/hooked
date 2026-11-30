<script>
  // The auto-tags extension's settings section: settings.json's `autoTags`, followed by the loop.
  import { settings, updateSettings } from '@hooked/ext/ui';
</script>

<h2>Auto-tags</h2>
<label class="check">
  <input type="checkbox" checked={settings.autoTags} onchange={(e) => updateSettings({ autoTags: e.currentTarget.checked })} />
  <span>Auto-tag new sessions from their content (one Haiku call per session after its first turn; existing tags are kept)</span>
</label>
<p class="hint" style="margin:var(--space-6) 0 0">Suggest in a session's Edit tags dialog works whatever this setting says, as long as the extension is on.</p>
