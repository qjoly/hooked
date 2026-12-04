<script>
  import { ago, fmtTokens, fmtCost } from '#lib/format.js';
  import { AGENT_STATUS, agentActivity } from '#lib/subagentStatus.js';
  import AgentTrace from './AgentTrace.svelte';
  import Markdown from './Markdown.svelte';
  import Icon from '#lib/components/Icon.svelte';

  let { a, session } = $props();
  // A running agent opens on its live trace: that is what the user came to watch.
  let open = $state(a.status === 'running');

  const shortM = $derived((a.model || '').replace('claude-', '').replace(/-\d{8}$/, ''));
  const st = $derived(AGENT_STATUS[a.status] || null);
  const running = $derived(a.status === 'running');
  const activity = $derived(running ? agentActivity(a) : '');
  const metrics = $derived.by(() => {
    if (running) {
      const n = a.progress ? a.progress.toolUses : 0;
      return [shortM, `${n} tool${n === 1 ? '' : 's'}`, a.progress && a.progress.updatedAt ? ago(a.progress.updatedAt) : ''].filter(Boolean).join(' · ');
    }
    const parts = [shortM];
    if (a.totalTokens != null) parts.push(`${fmtTokens(a.totalTokens)} tok`);
    if (a.toolUses != null) parts.push(`${a.toolUses} tools`);
    if (a.cost != null) parts.push(fmtCost(a.cost));
    return parts.filter(Boolean).length > 1 || a.cost != null ? parts.filter(Boolean).join(' · ') : ago(a.ts);
  });
</script>

<div class="change" class:open>
  <div class="change-head" title={a.description} onclick={() => (open = !open)}>
    <span class="ch-arrow">▸</span>
    {#if st}<Icon name={st.icon} size={13} color="var(--{st.tint})" title={st.label} />{/if}
    <span class="ch-name">{a.type || 'agent'}</span>
    {#if a.background}<span class="sa-tag" title="Launched in the background">bg</span>{/if}
    <span class="ch-path">{a.description}</span>
    <span class="ch-count">{metrics}</span>
  </div>
  {#if activity}
    <div class="sa-now" title={activity}><span class="sa-now-dot"></span>{activity}</div>
  {/if}
  <div class="change-ops">
    {#if a.prompt}
      <div class="sa-block"><div class="sa-label"><Icon name="file-in" size={13} /> Instructions</div><div class="md"><Markdown text={a.prompt} /></div></div>
    {/if}
    <div class="sa-block">
      <div class="sa-label"><Icon name="file-out" size={13} /> Result</div>
      {#if a.result}<div class="md"><Markdown text={a.result} /></div>
      {:else if running}<div class="pane-empty">Still working…</div>
      {:else}<div class="pane-empty">No result (subagent interrupted or produced no output).</div>{/if}
    </div>
    {#if a.agentId}
      <div class="sa-block"><AgentTrace {session} agentId={a.agentId} live={running} rev={a.progress ? a.progress.updatedAt : null} autoOpen={running} /></div>
    {/if}
  </div>
</div>

<style>
  .sa-tag {
    flex: 0 0 auto; font: 700 var(--t-micro) var(--mono); color: var(--muted);
    border: 1px solid var(--border2); border-radius: var(--radius-5); padding: 0 var(--space-4);
  }
  .sa-now {
    display: flex; align-items: center; gap: var(--space-7); padding: 0 var(--space-16) var(--space-10) var(--space-40);
    font: var(--t-meta) var(--mono); color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0;
  }
  .sa-now-dot { flex: 0 0 auto; width: 6px; height: 6px; border-radius: var(--radius-round); background: var(--working); animation: sa-pulse 1.4s ease-in-out infinite; }
  @keyframes sa-pulse { 50% { opacity: .3; } }
</style>
