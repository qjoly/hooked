<script>
  // GitHub's settings section: settings.json's `autoPrWatch` and `autoPrReviewTag`.
  import { settings, updateSettings } from '@hooked/ext/ui';
</script>

<h2>GitHub</h2>
<p class="hint">A watched pull request wakes its session with a message when checks fail or all pass, a merge conflict appears, no check reports 15 min after a push, or someone else comments. A session can always watch one itself through the <code>watch_pull_request</code> tool. hooked stops after the PR is merged or closed, or after 10 comment-only wakes in a row.</p>
<label class="check">
  <input type="checkbox" checked={!!settings.autoPrWatch}
         onchange={(e) => updateSettings({ autoPrWatch: e.currentTarget.checked })} />
  <span>Watch the open PR you authored that a driven session links last (each wake is a turn)</span>
</label>
<label class="check">
  <input type="checkbox" checked={settings.autoPrReviewTag} onchange={(e) => updateSettings({ autoPrReviewTag: e.currentTarget.checked })} />
  <span>Auto-tag a session <code>pr-approved</code> / <code>pr-changes-requested</code> when its most recent linked PR gets reviewed on GitHub (read-only, checked every minute for active PRs and less often for quiet ones)</span>
</label>
