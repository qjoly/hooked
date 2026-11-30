<script>
  // A tool rendered inline in the conversation.
  // File-mutating tools (Write/Edit/MultiEdit/NotebookEdit) show a Pierre diff INLINE and
  // uncollapsed by default (unified, or side-by-side per Settings), clamped to a max height so small edits (a handful
  // of lines) are visible at a glance; a "Show more" toggle appears only when the diff
  // overflows the clamp. Other tools keep a compact chip that expands to JSON input/result.
  // State is local; since the list is keyed by tool_use id it survives live re-renders.
  import Lightbox from './Lightbox.svelte';
  import PierreDiff from './PierreDiff.svelte';
  import ShowWork from './ShowWork.svelte';
  import Icon from '#lib/components/Icon.svelte';
  import { ui } from '#lib/state.svelte.js';
  import { userFileUrl } from '#lib/api.js';
  import { floating } from '#lib/floating.svelte.js';
  import { extensions } from '#lib/extensions.svelte.js';
  let { t, diff = null, ask = null, todos = null, send = null, show = null, session = null, agent = null } = $props();
  const hasDiff = $derived(!!(diff && diff.ops && diff.ops.length));

  // SendUserFile: files delivered to the user. Images render as click-to-expand thumbnails; other
  // files render as a click-to-open link. URLs are served by /api/user-file (transcript allowlist).
  const hasSend = $derived(!!(send && send.files && send.files.length));
  const fileUrl = (f) => userFileUrl(session, agent, f.path);
  let zoom = $state(null);
  function imgFail(e) { const b = e.currentTarget.closest('.send-img'); if (b) b.style.display = 'none'; }

  // non-diff tools: collapsible JSON input / result. AskUserQuestion (`ask` = the questions
  // payload) renders read-only — header, question, options — instead of raw JSON, and marks the
  // option(s) you picked, parsed from the tool result (`…="label"` pairs, comma-joined if multi).
  // "Expand all" (ui.toolsOpen, transient) shows every chip; a click still collapses one. The two
  // states are kept apart: switching the global on never hides a chip opened by hand, and switching
  // it off brings back exactly the chips opened by hand — the old XOR did the opposite.
  // A Grafana query from any MCP server name, or a show_query; it opens in a floating window.
  // Buttons extensions put on the chip of a tool they know (contributes.toolChip): each opens the
  // extension's window on this call (Grafana views: View on a Grafana query).
  const chips = $derived(t.id ? extensions.list.filter((e) => e.active && e.windowModule).flatMap((e) =>
    e.toolChip.filter((c) => (!c.needsResult || t.result) && new RegExp(c.match).test(t.name || '')).map((c) => ({ ...c, extension: e.id }))) : []);
  const openChip = (e, c) => { e.stopPropagation(); floating.ext = { id: c.extension, props: { session, agent, id: t.id, name: t.name } }; };

  // TodoWrite (Claude Code's, and hooked's pi package's in every pi session): the progress in the
  // chip and the list as a checklist, instead of the raw JSON. Same icons as the dock's Tasks card.
  const TODO_ICON = { completed: 'checkbox-done', in_progress: 'in-progress', pending: 'checkbox' };
  const todoDone = $derived(todos ? todos.filter((x) => x.status === 'completed').length : 0);
  const todoCur = $derived(todos ? todos.find((x) => x.status === 'in_progress') : null);

  let open = $state(false);        // opened by hand while "expand all" is off
  let collapsed = $state(false);   // collapsed by hand while "expand all" is on
  const hasDetail = $derived(!!(t.inputText || t.result || ask || (todos && todos.length)));
  const shown = $derived(hasDetail && (ui.toolsOpen ? !collapsed : open));
  function toggleDetail() { if (ui.toolsOpen) collapsed = !collapsed; else open = !open; }
  const answers = $derived.by(() => (ask && t.result)
    ? [...t.result.matchAll(/="([^"]*)"/g)].map((m) => m[1]) : []);
  const isPicked = (label) => answers.some((a) => a === label || a.split(',').map((s) => s.trim()).includes(label));
  const answerText = $derived(answers.length ? answers.join('  ·  ') : (ask && t.result ? t.result.trim() : ''));

  // diff tools: SMALL diffs render inline (at-a-glance), clamped + "Show more" if they overflow.
  // BIG diffs stay collapsed and render only on expand. Rendering a diff runs @pierre/diffs' TextMate
  // highlighter, which is heavy for large hunks — but the old freeze on session switch was the
  // hidden Files pane rendering every diff at once (now lazy-mounted), not these few inline ones,
  // so small conversation edits are cheap to show. State is local, keyed by tool_use id.
  let expanded = $state(false);
  let box = $state(null);          // the clamped diff container (inline/small only)
  let overflowing = $state(false);
  const CLAMP = 260;               // ~12 lines; small edits fit without scrolling
  const diffLines = $derived.by(() => {
    if (!hasDiff) return 0;
    const nl = (x) => (x ? (x.match(/\n/g) || []).length + 1 : 0);
    let n = 0;
    for (const o of diff.ops) n += Math.max(nl(o.old), nl(o.new), nl(o.content));
    return n;
  });
  const BIG_DIFF = 12;             // > ~12 lines → collapsed by default (render on expand)
  const bigDiff = $derived(diffLines > BIG_DIFF);
  const showDiff = $derived(hasDiff && (!bigDiff || expanded));
  $effect(() => {
    const el = box;                // read tracked deps before the guard
    if (!showDiff || bigDiff || !el) return; // clamp/overflow logic is for the inline (small) case
    const check = () => { overflowing = el.scrollHeight > CLAMP + 8; };
    const ro = new ResizeObserver(check);
    ro.observe(el);
    check();
    return () => ro.disconnect();
  });
</script>

{#if show}
  <ShowWork {show} result={t.result} {session} {agent} />
{:else if hasDiff}
  <div class="tool tool-diff" class:expanded>
    <!-- toujours cliquable : même sur un petit diff, le clic déplie le chemin complet -->
    <span class="chip chip-diff clickable" onclick={() => (expanded = !expanded)}>
      <Icon name="tool" size={13} /> {t.name}{#if t.detail}<span class="chip-d" title={t.detail}>{t.detail}</span>{/if}{#if bigDiff}<span class="diff-size">{diffLines} lines</span>{/if}<span class="chip-x"><Icon name="chevron-right" size={13} /></span>
    </span>
    {#if showDiff}
      <div class="td-diff" class:clamped={!bigDiff && !expanded} bind:this={box}>
        {#each diff.ops as o}
          {#if o.all}<div class="diff-tag">replace all occurrences</div>{/if}
          <PierreDiff
            oldStr={o.kind === 'notebook' ? '' : (o.old || '')}
            newStr={o.kind === 'write' ? (o.content || '') : (o.new || '')}
            name={diff.name}
            diffStyle={ui.diffSplit ? 'split' : 'unified'} />
        {/each}
      </div>
    {/if}
    {#if !bigDiff && overflowing}
      <button class="diff-more" onclick={() => (expanded = !expanded)}>{#if expanded}<Icon name="arrow-up" size={13} /> Show less{:else}<Icon name="chevron-down" size={13} /> Show more{/if}</button>
    {/if}
  </div>
{:else if hasSend}
  <div class="tool tool-send">
    <span class="chip chip-send"><Icon name="paperclip" size={13} /> Sent to you{#if send.caption}<span class="chip-d">{send.caption}</span>{/if}</span>
    <div class="send-files">
      {#each send.files as f}
        {#if f.kind === 'image'}
          <button class="send-img" title="{f.name} — click to expand" onclick={() => (zoom = fileUrl(f))}>
            <img src={fileUrl(f)} alt={f.name} loading="lazy" onerror={imgFail} />
          </button>
        {:else}
          <a class="send-file" href={fileUrl(f)} target="_blank" rel="noopener" title={f.path}>
            <span class="sf-ico"><Icon name="file" size={13} /></span><span class="sf-name">{f.name}</span><span class="sf-open"><Icon name="external" size={13} /></span>
          </a>
        {/if}
      {/each}
    </div>
  </div>
  <Lightbox src={zoom} onclose={() => (zoom = null)} />
{:else}
  <div class="tool" class:has-detail={hasDetail} class:open={shown}>
    <span class="chip" onclick={() => { if (hasDetail) toggleDetail(); }}>
      {#if todos}<Icon name="checkbox-done" size={13} /> Tasks<span class="chip-d">{todoDone}/{todos.length}{#if todoCur}{' · ' + (todoCur.activeForm || todoCur.content)}{/if}</span>{:else}<Icon name="tool" size={13} /> {t.name}{#if t.detail}<span class="chip-d" title={t.detail}>{t.detail}</span>{/if}{/if}{#each chips as c (c.extension + c.label)}<button class="chip-view" onclick={(e) => openChip(e, c)} title={c.title || ''}><Icon name={c.icon || 'package'} size={12} /> {c.label}</button>{/each}{#if hasDetail}<span class="chip-x"><Icon name="chevron-right" size={13} /></span>{/if}
    </span>
    {#if shown}
      <div class="tool-detail">
        {#if ask}
          <div class="td-sec">
            <div class="td-h">question</div>
            <div class="ask-ro">
              {#each ask as q}
                <div class="q-block">
                  {#if q.header}<span class="q-chip">{q.header}</span>{/if}
                  <div class="q-text">{q.question}</div>
                  {#if q.multiSelect}<div class="q-hint">Multiple choices allowed</div>{/if}
                  <div class="q-opts">
                    {#each q.options || [] as o}
                      <div class="q-opt" class:sel={isPicked(o.label)}>
                        <span class="q-opt-body">
                          <span class="q-opt-label">{#if isPicked(o.label)}<span class="ask-check"><Icon name="check" size={13} tint={false} /> </span>{/if}{o.label}</span>
                          {#if o.description}<span class="q-opt-desc">{o.description}</span>{/if}
                        </span>
                      </div>
                    {/each}
                  </div>
                </div>
              {/each}
            </div>
          </div>
          {#if answerText}<div class="td-sec"><div class="td-h">answer</div><div class="ask-answer">{answerText}</div></div>{/if}
        {:else if todos}
          <div class="td-sec todo-list">
            {#each todos as x, i (i)}
              <div class="todo-item" class:cur={x.status === 'in_progress'} class:done={x.status === 'completed'}>
                <span class="todo-st"><Icon name={TODO_ICON[x.status] || 'checkbox'} size={13} /></span>
                <span class="todo-txt">{x.status === 'in_progress' && x.activeForm ? x.activeForm : x.content}</span>
              </div>
            {/each}
          </div>
        {:else}
          {#if t.inputText}<div class="td-sec"><div class="td-h">input</div><pre>{t.inputText}</pre></div>{/if}
          {#if t.result}<div class="td-sec"><div class="td-h">result</div><pre>{t.result}</pre></div>{/if}
        {/if}
      </div>
    {/if}
  </div>
{/if}

<style>
  /* TodoWrite: the list as a checklist (the same marks as the dock's Tasks card) */
  .todo-list { display: flex; flex-direction: column; gap: var(--space-3); }
  .todo-item { display: flex; align-items: flex-start; gap: var(--space-6); font-size: var(--t-ui); color: var(--text); }
  .todo-st { flex: none; display: inline-flex; color: var(--muted); margin-top: 1px; }
  .todo-item.cur .todo-st, .todo-item.cur .todo-txt { color: var(--accent-d); }
  .todo-item.cur .todo-txt { font-weight: 500; }
  .todo-item.done .todo-txt { color: var(--muted); text-decoration: line-through; }

  /* taille d'un gros diff replié (indice avant ouverture) */
  .diff-size { font-family: var(--mono); font-size: var(--t-micro); color: var(--muted); margin-left: var(--space-6); }

  /* SendUserFile : chip « envoyé » + miniatures images / liens fichiers */
  .tool-send { display: flex; flex-direction: column; gap: var(--space-6); }
  .chip-send { align-self: flex-start; }
  .chip-view { flex: none; display: inline-flex; align-items: center; gap: var(--space-4); border: 1px solid rgba(var(--accent-rgb), .3); background: var(--bg2); color: var(--accent-d); font: inherit; padding: 0 var(--space-6); border-radius: var(--radius-5); cursor: pointer; }
  .chip-view:hover { border-color: var(--accent); }
  .send-files { display: flex; flex-wrap: wrap; gap: var(--space-8); }
  .send-img {
    padding: 0; border: 1px solid var(--border); border-radius: var(--radius-8); background: var(--bg2);
    cursor: zoom-in; overflow: hidden; line-height: 0; max-width: 220px;
  }
  .send-img:hover { border-color: var(--accent); }
  .send-img img { display: block; max-width: 220px; max-height: 160px; object-fit: contain; }
  .send-file {
    display: inline-flex; align-items: center; gap: var(--space-6); max-width: 260px;
    padding: var(--space-6) var(--space-10); border: 1px solid var(--border); border-radius: var(--radius-8);
    background: var(--bg2); color: var(--text); text-decoration: none; font-size: var(--t-ui);
  }
  .send-file:hover { border-color: var(--accent); background: var(--bg3); }
  .sf-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sf-open { color: var(--muted); margin-left: var(--space-2); }

</style>
