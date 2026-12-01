<script>
  // The Panels settings section: settings.json's `featureFlags.showPanels`, read at launch.
  import { settings, updateSettings } from '@hooked/ext/ui';
</script>

<h2>Panels</h2>
<label class="check">
  <input type="checkbox" checked={!!settings.featureFlags?.showPanels}
         onchange={(e) => updateSettings({ featureFlags: { ...settings.featureFlags, showPanels: e.currentTarget.checked } })} />
  <span>Interactive panels: Claude gets the <code>show_panel</code> tool and draws small sandboxed Luau panels in the desktop app (Rune). Applies from the next launch or resume.</span>
</label>
