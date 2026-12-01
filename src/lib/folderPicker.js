// Folder picker in the page (FolderPickerModal): browses the folders of the machine that runs
// hooked, so it works from any browser. Same answer shape as the old native dialog endpoint, which
// extensions rely on (`@hooked/ext/ui`): { ok: true, data: { dir } } or { ok: true, data: { canceled: true } }.
import { openModal } from './state.svelte.js';

export function pickFolder(start, { title } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (data) => { if (!done) { done = true; resolve({ ok: true, status: 200, data }); } };
    openModal('folderPicker', {
      start: start || '',
      title,
      onPick: (dir) => finish({ dir }),
      onClose: () => finish({ canceled: true }),
    });
  });
}
