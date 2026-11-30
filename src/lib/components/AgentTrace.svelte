<script>
  // "View internal trace" drill-in shared by the Agents and Workflows cards: loads the agent's own
  // transcript once (GET /api/agent) and renders it as chat bubbles, toggled in place.
  import { getAgent } from '#lib/api.js';
  import ChatBubble from './ChatBubble.svelte';
  import Icon from '#lib/components/Icon.svelte';

  let { session, agentId } = $props();
  let messages = $state(null);
  let visible = $state(false);
  let loading = $state(false);
  let failed = $state(false);

  async function toggle() {
    if (messages) { visible = !visible; return; }
    loading = true; failed = false;
    try {
      messages = (await getAgent(session, agentId)).messages || [];
      visible = true;
    } catch (_) { failed = true; }
    loading = false;
  }
</script>

<div class="at">
  <button class="at-drill" disabled={loading} onclick={toggle}>
    {#if !loading}<Icon name={visible ? 'chevron-down' : 'chevron-right'} size={13} />{/if}
    {loading ? 'loading…' : visible ? 'Hide trace' : 'View internal trace'}
  </button>
  {#if failed}
    <div class="pane-empty">Trace unavailable.</div>
  {:else if visible && messages}
    <div class="chat at-chat">
      {#if messages.length}
        {#each messages as m, i (m.ts + ':' + i)}<ChatBubble {m} {session} agent={agentId} />{/each}
      {:else}
        <div class="pane-empty">No internal steps.</div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .at-drill {
    display: inline-flex; align-items: center; gap: var(--space-5); background: none; border: 1px solid var(--border2);
    border-radius: var(--radius-7); padding: var(--space-3) var(--space-9); font: 600 11.5px var(--mono); color: var(--accent-d); cursor: pointer;
  }
  .at-drill:hover:not(:disabled) { border-color: var(--accent); }
  .at-drill:disabled { opacity: .6; cursor: default; }
  .at-chat { margin-top: var(--space-8); padding: var(--space-8) var(--space-10); border: 1px solid var(--border); border-radius: var(--radius-10); background: var(--bg); max-height: 46vh; overflow: auto; }
</style>
