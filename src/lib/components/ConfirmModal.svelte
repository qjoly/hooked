<script>
  import { closeModal } from '#lib/state.svelte.js';
  import Icon from '#lib/components/Icon.svelte';
  // r = { title, message?, confirmLabel?, confirmIcon?, cancelLabel?, danger?, onConfirm }
  let { r } = $props();
  function doConfirm() {
    const cb = r.onConfirm;
    closeModal();      // ferme d'abord, puis exécute (l'action peut naviguer, ex. delete → '/')
    if (typeof cb === 'function') cb();
  }
</script>

<div class="cf">
  <div class="cf-title">{r.title}</div>
  {#if r.message}<div class="cf-msg">{r.message}</div>{/if}
  <div class="cf-foot">
    <button class="cf-btn cf-cancel" onclick={closeModal}>{r.cancelLabel || 'Cancel'}</button>
    <!-- svelte-ignore a11y_autofocus -->
    <button class="cf-btn cf-confirm" class:danger={r.danger} autofocus onclick={doConfirm}>{#if r.confirmIcon}<Icon name={r.confirmIcon} size={14} tint={false} />{/if}{r.confirmLabel || 'Confirm'}</button>
  </div>
</div>

<style>
  .cf-title { font-size: var(--t-title); line-height: var(--lh-title); font-weight: 800; padding-right: var(--space-24); }
  .cf-msg { font-size: var(--t-ui); color: var(--muted); line-height: 1.55; margin-top: var(--space-8); white-space: pre-wrap; }
  .cf-foot { display: flex; justify-content: flex-end; gap: var(--space-8); margin-top: var(--space-20); }
  .cf-btn { display: inline-flex; align-items: center; justify-content: center; gap: var(--space-6); border-radius: var(--radius-9); padding: var(--space-8) var(--space-16); font: inherit; font-size: var(--t-ui); font-weight: 600; cursor: pointer; border: 1px solid transparent; }
  .cf-cancel { background: var(--chip); color: var(--text); border-color: var(--border); }
  .cf-cancel:hover { background: var(--hover); }
  .cf-confirm { background: var(--accent); color: var(--accent-fg); font-weight: 700; }
  .cf-confirm:hover { background: var(--accent-d); }
  .cf-confirm.danger { background: var(--danger); }
  .cf-confirm.danger:hover { filter: brightness(.93); }
</style>
