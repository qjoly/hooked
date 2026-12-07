// Drag-and-drop of sessions into and out of groups (sidebar rows, fleet cards, group tabs).
// Svelte actions sharing one private MIME type: `use:dragSession={id}` on anything that represents
// a session, `use:dropSession={targetId}` on anything a session can be dropped onto — the dragged
// session then nests under the target, sub-sessions included — and `use:dropDetach` on a zone that takes a session OUT
// of its group. `use:dropFolder={folderId}` files it in a sidebar folder (null takes it out). While
// hovering, the target gets the `drop-over` class. `dnd.id` mirrors the drag so panels can reveal their detach zone only while a grouped session is in flight.
import { ui, joinGroup, leaveGroup, isGrouped, folderOf, moveToFolder, dnd } from './state.svelte.js';

const MIME = 'application/x-hooked-session';
let dragging = null; // id being dragged — dataTransfer is unreadable during dragover

export function dragSession(node, id) {
  let cur = id;
  node.draggable = true;
  const start = (e) => {
    dragging = cur;
    dnd.id = cur;
    e.dataTransfer.setData(MIME, cur);
    e.dataTransfer.effectAllowed = 'move';
    node.classList.add('dragging');
  };
  const end = () => { dragging = null; dnd.id = null; node.classList.remove('dragging'); };
  node.addEventListener('dragstart', start);
  node.addEventListener('dragend', end);
  return {
    update(next) { cur = next; },
    destroy() { node.removeEventListener('dragstart', start); node.removeEventListener('dragend', end); },
  };
}

const parentOf = (id) => ui.meta[id] && (ui.meta[id].groupParent || ui.meta[id].groupOf);
// A drop is useful only when the target isn't already the parent, and refused onto the dragged
// session's own sub-tree (a cycle).
function accepts(target) {
  if (!dragging || !target || parentOf(dragging) === target) return false;
  for (let p = target; p; p = parentOf(p)) if (p === dragging) return false;
  return true;
}

// Generic drop target: `ok()` says whether the current drag is welcome, `act(id)` handles it.
function dropTarget(node, ok, act) {
  let depth = 0; // dragenter/leave fire for every child element
  const over = (e) => {
    if (!ok()) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  };
  const enter = (e) => { if (!ok()) return; e.preventDefault(); depth++; node.classList.add('drop-over'); };
  const leave = () => { if (depth && --depth === 0) node.classList.remove('drop-over'); };
  const drop = (e) => {
    depth = 0;
    node.classList.remove('drop-over');
    const id = e.dataTransfer.getData(MIME);
    if (!id || !ok()) return;
    e.preventDefault();
    e.stopPropagation();
    act(id);
  };
  node.addEventListener('dragover', over);
  node.addEventListener('dragenter', enter);
  node.addEventListener('dragleave', leave);
  node.addEventListener('drop', drop);
  return () => {
    node.removeEventListener('dragover', over);
    node.removeEventListener('dragenter', enter);
    node.removeEventListener('dragleave', leave);
    node.removeEventListener('drop', drop);
  };
}

export function dropSession(node, target) {
  let cur = target;
  const off = dropTarget(node, () => accepts(cur), (id) => joinGroup(id, cur));
  return { update(next) { cur = next; }, destroy: off };
}

export function dropFolder(node, folder) {
  let cur = folder;
  const off = dropTarget(node, () => !!dragging && folderOf(dragging) !== cur, (id) => moveToFolder(id, cur));
  return { update(next) { cur = next; }, destroy: off };
}

// Drop zone that takes the dragged session out of its group (a lone session has nothing to leave).
export function dropDetach(node) {
  const off = dropTarget(node, () => !!(dragging && isGrouped(dragging)), (id) => leaveGroup(id));
  return { destroy: off };
}
