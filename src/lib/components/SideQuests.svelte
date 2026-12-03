<script>
  import { goto } from '$app/navigation';
  import Icon from '#lib/components/Icon.svelte';
  import { launch, setSideQuest } from '#lib/api.js';
  import { loadSessions, settings, ui } from '#lib/state.svelte.js';

  let { id, project = null, provider = 'claude', messages = [], states = {} } = $props();

  let local = $state({});
  $effect(() => { id; local = {}; });
  const done = $derived({ ...states, ...local });
  function mark(key, value) {
    local = { ...local, [key]: value };
    setSideQuest(id, key, value).catch(() => {});
  }

  const quests = $derived(
    (messages || [])
      .flatMap((m) => (m.parts || []).filter((p) => p.quest && p.tool?.id))
      .map((p) => ({ key: p.tool.id, ...p.quest }))
      .filter((q) => !done[q.key])
      .slice(-3),
  );

  let starting = $state(null);
  let error = $state(null);
  async function start(q) {
    if (starting) return;
    starting = q.key;
    error = null;
    const res = await launch({
      cwd: q.cwd || project, prompt: q.prompt, provider,
      permissionMode: settings.defaultMode || 'default',
      groupWith: id, incognito: ui.incognito || undefined,
    }).catch((e) => ({ ok: false, data: { error: e?.message || 'failed' } }));
    starting = null;
    if (!res.ok) { error = { key: q.key, text: res.data?.error || 'failed' }; return; }
    mark(q.key, res.data.sessionId ? 'started:' + res.data.sessionId : 'started');
    loadSessions();
    if (res.data.sessionId) goto('/session/' + res.data.sessionId);
  }
</script>

{#each quests as q (q.key)}
  <div class="followup">
    <div class="fu-head">
      <span class="fu-ico"><Icon name="zap" size={14} /></span> <span class="sq-title" title={q.title}>Side quest: {q.title}</span>
      <button class="fu-x" title="Dismiss" aria-label="Dismiss" onclick={() => mark(q.key, 'dismissed')}><Icon name="close" size={14} /></button>
    </div>
    {#if q.why}<div class="fu-text">{q.why}</div>{/if}
    <details class="sq-prompt">
      <summary>Prompt{#if q.cwd && q.cwd !== project} · <code>{q.cwd}</code>{/if}</summary>
      <div class="fu-text">{q.prompt}</div>
    </details>
    <div class="fu-actions">
      <button class="fu-take" disabled={starting === q.key} onclick={() => start(q)}>
        {#if starting === q.key}Starting…{:else}<Icon name="plus" size={14} /> Start session{/if}
      </button>
      {#if error?.key === q.key}<span class="sq-err">✗ {error.text}</span>{/if}
    </div>
  </div>
{/each}

<style>
  .sq-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sq-prompt { margin: var(--space-6) 0 var(--space-8); font-size: var(--t-meta); color: var(--muted); }
  .sq-prompt summary { cursor: pointer; }
  .sq-prompt code { font-size: var(--t-meta); }
  .sq-err { font-size: var(--t-meta); color: var(--danger); }
</style>
