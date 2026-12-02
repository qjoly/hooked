<script>
  import { tick } from 'svelte';
  import Icon from '#lib/components/Icon.svelte';
  import { quoteComment } from '#lib/quoteComment.js';

  // Comment on a passage of an agent's reply: selecting text inside an assistant bubble of `root`
  // offers a "Comment" button, and the comment is handed to `onadd` as Markdown (quote + comment).
  // The same gesture as on a pending plan (cf. Plan.svelte), which keeps its own inline draft.
  let { root, onadd } = $props();

  const POPOVER_WIDTH = 360;
  const EDGE_MARGIN = 12;

  let sel = $state(null);        // { text, top, bottom, left } of the current selection
  let drafting = $state(false);
  let draftText = $state('');
  let draftInput = $state(null);

  function onMouseUp() {
    // While drafting, clicks land in the popover: the passage being commented must not change.
    if (drafting) return;
    const s = window.getSelection?.();
    const text = s && !s.isCollapsed && s.rangeCount ? s.toString().trim() : '';
    if (!text) { sel = null; return; }
    const range = s.getRangeAt(0);
    const node = range.commonAncestorContainer;
    const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    // A selection spanning two bubbles has no assistant bubble as common ancestor: ignored.
    if (!root || !root.contains(el) || !el.closest('.bubble.assistant')) { sel = null; return; }
    const r = range.getBoundingClientRect();
    sel = { text, top: r.top, bottom: r.bottom, left: r.left + r.width / 2 };
  }

  // The button is placed in viewport coordinates, so it would stay behind when the reply scrolls.
  function onScroll() { if (!drafting) sel = null; }

  async function openDraft() {
    drafting = true;
    draftText = '';
    await tick();
    draftInput?.focus();
  }
  function close() { drafting = false; draftText = ''; sel = null; }
  function addComment() {
    if (!draftText.trim()) return;
    onadd(quoteComment(sel.text, draftText));
    window.getSelection?.()?.removeAllRanges();
    close();
  }
  function onDraftKeydown(e) {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); addComment(); }
    if (e.key === 'Escape') {
      // Escape also arms the session interrupt on the window (cf. SessionDetail).
      e.stopPropagation();
      close();
    }
  }

  // Centred under the selection, kept inside the viewport.
  const popoverLeft = $derived.by(() => {
    if (!sel) return 0;
    const half = POPOVER_WIDTH / 2 + EDGE_MARGIN;
    return Math.max(half, Math.min(sel.left, window.innerWidth - half));
  });
</script>

<svelte:window onmouseup={onMouseUp} onscrollcapture={onScroll} />

{#if sel && !drafting}
  <button class="sel-comment" style="top:{sel.top - 34}px; left:{sel.left}px"
          onmousedown={(e) => e.preventDefault()} onclick={openDraft}>
    <Icon name="pencil" size={13} tint={false} /> Comment
  </button>
{:else if sel}
  <div class="sel-draft" style="top:{sel.bottom + 8}px; left:{popoverLeft}px; width:{POPOVER_WIDTH}px">
    <blockquote class="sel-quote">{sel.text}</blockquote>
    <textarea bind:this={draftInput} bind:value={draftText} placeholder="Comment on this passage…" rows="2"
              onkeydown={onDraftKeydown}></textarea>
    <div class="sel-actions">
      <button class="btn primary" onclick={addComment} disabled={!draftText.trim()}>Add comment</button>
      <button class="btn" onclick={close}>Cancel</button>
      <span class="sel-hint">added to your reply</span>
    </div>
  </div>
{/if}

<style>
  .sel-comment {
    position: fixed; z-index: 40; transform: translateX(-50%);
    font-size: var(--t-meta); font-weight: 600; padding: var(--space-4) var(--space-10);
    border-radius: var(--radius-8); border: none; background: var(--accent-d); color: #fff;
    cursor: pointer; box-shadow: var(--shadow);
  }
  .sel-draft {
    position: fixed; z-index: 40; transform: translateX(-50%); box-sizing: border-box;
    max-width: calc(100vw - var(--space-24)); padding: var(--space-10);
    background: var(--surface); border: 1px solid color-mix(in srgb, var(--accent) 50%, var(--border));
    border-radius: var(--radius-10); box-shadow: var(--shadow);
  }
  .sel-quote {
    margin: 0; padding: 0 0 0 var(--space-9); border-left: 2px solid var(--border2);
    color: var(--muted); font-size: var(--t-meta); white-space: pre-wrap;
    max-height: 6em; overflow-y: auto;
  }
  .sel-draft textarea {
    width: 100%; margin-top: var(--space-6); box-sizing: border-box; resize: vertical;
    font: inherit; font-size: var(--t-ui); padding: var(--space-6) var(--space-8);
    border: 1px solid var(--border); border-radius: var(--radius-8);
    background: var(--surface); color: var(--text);
  }
  .sel-actions { display: flex; align-items: center; gap: var(--space-8); margin-top: var(--space-6); }
  .sel-hint { margin-left: auto; font-size: var(--t-micro); color: var(--muted); font-style: italic; }
  .btn {
    font: inherit; font-size: var(--t-ui); font-weight: 600; padding: var(--space-6) var(--space-12);
    border-radius: var(--radius-9); border: 1px solid var(--border); background: none;
    color: var(--text); cursor: pointer;
  }
  .btn:hover:not(:disabled) { border-color: var(--accent); }
  .btn:disabled { opacity: .5; cursor: default; }
  .btn.primary { background: var(--accent-d); color: #fff; border-color: var(--accent-d); }
</style>
