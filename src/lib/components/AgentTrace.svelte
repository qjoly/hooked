<script>
  // "View internal trace" drill-in shared by the Agents and Workflows cards: loads the agent's own
  // transcript (GET /api/agent) and renders it as chat bubbles, toggled in place. While the agent
  // runs (`live`), the trace follows it: it reloads whenever `rev` (the agent file's last write,
  // carried by the session detail) moves, and stays pinned to the bottom unless the user scrolled up.
  import { tick } from 'svelte';
  import { getAgent } from '#lib/api.js';
  import ChatBubble from './ChatBubble.svelte';
  import Icon from '#lib/components/Icon.svelte';

  let { session, agentId, live = false, rev = null, autoOpen = false } = $props();
  let messages = $state(null);
  let visible = $state(false);
  let loading = $state(false);
  let failed = $state(false);
  let box = $state(null);
  let loadedRev = null;
  let inFlight = false;

  async function load() {
    if (inFlight) return;
    inFlight = true;
    const want = rev;
    const stick = !box || box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    try {
      messages = (await getAgent(session, agentId)).messages || [];
      loadedRev = want;
      failed = false;
    } catch (_) { if (!messages) failed = true; }
    inFlight = false;
    if (live && stick) { await tick(); if (box) box.scrollTop = box.scrollHeight; }
  }

  async function toggle() {
    if (messages) { visible = !visible; if (visible && live && rev !== loadedRev) load(); return; }
    loading = true;
    await load();
    visible = !failed;
    loading = false;
  }

  $effect(() => {
    if (autoOpen && !messages && !loading) toggle();
  });

  // Follow a running agent: `rev` is read before the guards so the effect tracks it.
  $effect(() => {
    const r = rev;
    if (live && visible && messages && r !== loadedRev) load();
  });
</script>

<div class="at">
  <button class="at-drill" disabled={loading} onclick={toggle}>
    {#if !loading}<Icon name={visible ? 'chevron-down' : 'chevron-right'} size={13} />{/if}
    {loading ? 'loading…' : visible ? 'Hide trace' : 'View internal trace'}
  </button>
  {#if live && visible}<span class="at-live">live</span>{/if}
  {#if failed}
    <div class="pane-empty">Trace unavailable.</div>
  {:else if visible && messages}
    <div class="chat at-chat" bind:this={box}>
      {#if messages.length}
        {#each messages as m, i (m.ts + ':' + i)}<ChatBubble {m} {session} agent={agentId} />{/each}
      {:else}
        <div class="pane-empty">No internal steps yet.</div>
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
  .at-live { margin-left: var(--space-8); font: 700 var(--t-micro) var(--mono); color: var(--working); text-transform: uppercase; letter-spacing: .05em; }
  .at-chat { margin-top: var(--space-8); padding: var(--space-8) var(--space-10); border: 1px solid var(--border); border-radius: var(--radius-10); background: var(--bg); max-height: 46vh; overflow: auto; }
</style>
