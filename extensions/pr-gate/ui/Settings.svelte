<script>
  // The PR approval gate's settings section: settings.json's `prGate`, read at launch.
  import { settings, updateSettings } from '@hooked/ext/ui';
</script>

<h2>PR approval gate</h2>
<p class="hint">Before <code>gh pr create</code>, Claude opens the <code>pr-gate</code> window: you check the repo and branch, edit the title and description, then open, draft or deny the PR. One window queues the requests of every session. Needs the binary, built by <code>mise run pr-gate</code> (macOS). Applies from the next launch or resume.</p>
<label class="check">
  <input type="checkbox" checked={settings.prGate !== false}
         onchange={(e) => updateSettings({ prGate: e.currentTarget.checked })} />
  <span>Ask for approval before Claude opens a pull request</span>
</label>
