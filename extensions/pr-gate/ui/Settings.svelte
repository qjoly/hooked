<script>
  // The PR approval gate's settings section: settings.json's `prGate`, read at launch.
  import { settings, updateSettings } from '@hooked/ext/ui';
</script>

<h2>PR approval gate</h2>
<p class="hint">Before <code>gh pr create</code>, the agent (Claude or Pi) asks for your approval. The request shows up as a card in its session and in the PR window of the desktop app: you check the repo, the branch and the changes, edit the title and the description, then open, draft or deny the PR. Applies from the next launch or resume.</p>
<label class="check">
  <input type="checkbox" checked={settings.prGate !== false}
         onchange={(e) => updateSettings({ prGate: e.currentTarget.checked })} />
  <span>Ask for approval before the agent opens a pull request</span>
</label>
