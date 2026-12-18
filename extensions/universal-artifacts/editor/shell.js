// The page the apps open for a universal artifact (api.js `view`): the artifact in a sandboxed
// frame, a bar to edit its words and move its blocks, and a column listing its versions. The frame's scripts (editor/frame.js, editor/drag.js) hand each change over;
// this page saves it through hooked's API, which holds the artifacts server's token. Called with
// { slug }. The frame runs the agent's scripts too, so a message from it is only ever an edit of
// this artifact, which the agent can make anyway, or the block selected in it: changing its type,
// undo, restore and reload stay on this page's controls. The history quotes the artifact's words: they go in as text, never as markup.
(config) => {
  const frame = document.getElementById('artifact');
  const bar = document.getElementById('bar');
  const historyPanel = document.getElementById('history');
  const historyButton = document.getElementById('show-history');
  const historyNote = document.getElementById('history-note');
  const versionList = document.getElementById('versions');
  const editButton = document.getElementById('edit');
  const undoButton = document.getElementById('undo');
  const reloadButton = document.getElementById('reload');
  const blockType = document.getElementById('block-type');
  const status = document.getElementById('status');

  let version = null; // the version the frame shows: the baseVersion of the next save
  let latest = null; // the newest version known: what a frame that cannot tell (an SVG, an image) shows
  let editing = false;
  let blockTypes = []; // what a Markdown block can become, as the artifacts server lists it
  let selected = null; // { id, type }: the block selected in the frame
  let scroll = 0; // where the frame is scrolled to
  let restored = null; // { scroll, block }: what to show again once the frame is back
  let loads = 0; // a block's id only means something on the page it was read from
  let movable = null; // whether the frame's blocks can be dragged; null in a Markdown page, which has no drag
  const undoable = []; // the version before each save or restore, newest last
  let queue = Promise.resolve(); // one save, restore or history at a time, each on the version the previous left

  const send = (message) => frame.contentWindow?.postMessage({ source: 'hooked-artifact-editor', ...message }, '*');
  const show = (text, tone = '') => {
    status.textContent = text;
    status.dataset.tone = tone;
  };

  const call = async (route, options) => {
    try {
      const response = await fetch(`/api/universal-artifacts/${route}`, options);
      return { status: response.status, ...(await response.json().catch(() => ({}))) };
    } catch {
      return { status: 0, ok: false, error: 'hooked cannot be reached' };
    }
  };

  const post = (route, body) => call(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  const showBlock = (block) => {
    selected = block;
    blockType.hidden = !block;
    if (!block) return;
    const convertible = blockTypes.includes(block.type);
    blockType.disabled = !convertible;
    blockType.replaceChildren(...(convertible ? blockTypes : [block.type]).map((type) => {
      const label = type.replaceAll('-', ' ');
      return new Option(label[0].toUpperCase() + label.slice(1), type);
    }));
    blockType.value = block.type;
  };

  const reload = (block) => {
    version = null;
    loads++;
    restored = { scroll, block };
    showBlock(null);
    reloadButton.hidden = true;
    frame.src = frame.src;
  };

  const conflict = () => {
    undoable.length = 0;
    undoButton.hidden = true;
    reloadButton.hidden = false;
    show('The artifact changed since this page loaded. Reload to edit the current version.', 'error');
  };

  const save = async ({ id, edits }) => {
    if (version === null) return send({ type: 'refused', id });
    show('Saving…');
    const answer = await post('edit', { slug: config.slug, baseVersion: version, edits });
    if (answer.ok) {
      undoable.push(version);
      version = latest = answer.version;
      undoButton.hidden = false;
      send({ type: 'saved', id });
      show(`Saved, version ${version}`);
      if (answer.stale) reload();
      return loadHistory();
    }
    send({ type: 'refused', id });
    if (answer.status === 409) return conflict();
    show(answer.status === 422
      ? 'This text is not in the source as written (a script may write it): your change was undone.'
      : `Not saved: ${answer.error || `HTTP ${answer.status}`}`, 'error');
  };

  const convert = async (block, type, page) => {
    if (version === null || page !== loads) return show('The page changed meanwhile: select the block again.', 'error');
    show('Saving…');
    const answer = await post('convert', { slug: config.slug, baseVersion: version, block: block.id, type });
    if (answer.ok) {
      undoable.push(version);
      latest = answer.version;
      undoButton.hidden = false;
      show(`Saved, version ${latest}`);
      reload(block.id);
      return loadHistory();
    }
    if (selected) showBlock(selected);
    if (answer.status === 409) return conflict();
    show(answer.status === 422 ? 'This block cannot take that type: nothing was changed.'
      : `Not saved: ${answer.error || `HTTP ${answer.status}`}`, 'error');
  };

  // The ids the frame holds name the elements of one version: once the move is saved, the page
  // loads again to get the new ones, and to show what was saved.
  const saveMove = async (move) => {
    if (version === null) return send({ type: 'move-refused' });
    show('Moving…');
    const answer = await post('edit', { slug: config.slug, baseVersion: version, move });
    if (answer.ok) {
      undoable.push(version);
      latest = answer.version;
      undoButton.hidden = false;
      show(`Moved, version ${latest}`);
      reload();
      return loadHistory();
    }
    send({ type: 'move-refused' });
    if (answer.status === 409) return conflict();
    show(`Not moved: ${answer.error || `HTTP ${answer.status}`}`, 'error');
  };

  // Puts a saved version back, as a new version: the one it replaces stays in the history. Resolves
  // with whether it did.
  const restore = async (target) => {
    show('Restoring…');
    const answer = await post('restore', { slug: config.slug, version: target, baseVersion: version ?? latest });
    if (answer.ok) {
      latest = answer.version;
      show(`Version ${target} restored, as version ${latest}`);
      reload();
      await loadHistory();
      return true;
    }
    if (answer.status === 409) conflict();
    else show(`Not restored: ${answer.error || `HTTP ${answer.status}`}`, 'error');
    return false;
  };

  const undo = async () => {
    if (undoable.length === 0 || !(await restore(undoable.at(-1)))) return;
    undoable.pop();
    undoButton.hidden = undoable.length === 0;
  };

  const restoreFromHistory = async (target) => {
    const replaced = version ?? latest;
    if (!(await restore(target))) return;
    undoable.push(replaced);
    undoButton.hidden = false;
  };

  const element = (tag, className, ...children) => {
    const el = document.createElement(tag);
    if (className) el.className = className;
    el.append(...children);
    return el;
  };

  const changedWords = ({ before, after }) => {
    if (!before && !after) return element('p', 'note', 'No word changed, only the layout or the code');
    const words = element('p', 'words');
    if (before) words.append(element('del', '', before));
    if (before && after) words.append(' → ');
    if (after) words.append(element('ins', '', after));
    return words;
  };

  const versionItem = (entry) => {
    const date = new Date(entry.at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    const item = element('li', '',
      element('p', 'meta', `Version ${entry.version} · ${entry.by === 'user' ? 'You' : 'Agent'} · ${date}`));
    if (entry.version === 1) item.append(element('p', '', 'Created'));
    if (entry.restoredFrom) item.append(element('p', '', `Restored version ${entry.restoredFrom}`));
    if (entry.change) item.append(changedWords(entry.change));
    if (entry.version === latest) {
      item.setAttribute('aria-current', 'true');
      item.append(element('p', 'note', 'Current version'));
      return item;
    }
    const button = element('button', '', 'Restore');
    button.type = 'button';
    button.setAttribute('aria-label', `Restore version ${entry.version}`);
    button.addEventListener('click', () => { queue = queue.then(() => restoreFromHistory(entry.version)); });
    item.append(button);
    return item;
  };

  // Does nothing while the column is closed: opening it asks again.
  const loadHistory = async () => {
    if (historyPanel.hidden) return;
    const answer = await call(`history?slug=${encodeURIComponent(config.slug)}`);
    if (!answer.ok) {
      versionList.replaceChildren();
      historyNote.textContent = answer.status === 404
        ? 'No history for this artifact: the artifacts server may need an update.'
        : `No history: ${answer.error || `HTTP ${answer.status}`}`;
      return;
    }
    latest = answer.version;
    historyNote.textContent = '';
    versionList.replaceChildren(...answer.history.map(versionItem));
    if (version !== null && version !== latest) conflict();
  };

  const toggleHistory = () => {
    historyPanel.hidden = !historyPanel.hidden;
    historyButton.setAttribute('aria-expanded', String(!historyPanel.hidden));
    queue = queue.then(loadHistory);
  };

  window.addEventListener('message', (event) => {
    if (event.source !== frame.contentWindow) return;
    const message = event.data;
    if (message?.source !== 'hooked-artifact-frame') return;
    if (message.type === 'ready' && Number.isInteger(message.version)) {
      version = message.version;
      editButton.hidden = false;
      blockTypes = Array.isArray(message.blockTypes) ? message.blockTypes.filter((type) => typeof type === 'string' && type) : [];
      showBlock(null);
      send({ type: 'mode', editing, ...restored });
      restored = null;
    } else if (message.type === 'scroll' && Number.isFinite(message.scroll)) {
      scroll = message.scroll;
    } else if (message.type === 'block') {
      const { id, type } = message.block ?? {};
      showBlock(Number.isInteger(id) && typeof type === 'string' && type ? { id, type } : null);
    } else if (message.type === 'edit') {
      queue = queue.then(() => save(message));
    } else if (message.type === 'move') {
      queue = queue.then(() => saveMove(message.move));
    } else if (message.type === 'movable') {
      movable = message.movable === true;
    } else if (message.type === 'error' && typeof message.message === 'string') {
      show(message.message.slice(0, 200), 'error');
    }
  });

  editButton.addEventListener('click', () => {
    editing = !editing;
    editButton.textContent = editing ? 'Done' : 'Edit';
    editButton.setAttribute('aria-pressed', String(editing));
    bar.classList.toggle('editing', editing);
    send({ type: 'mode', editing });
    const hint = blockTypes.length ? ' The menu changes its type.'
      : movable ? ' Drag a block to move it; ↑ while dragging takes the block around it.'
        : movable === false ? ' The blocks of this page cannot be moved.' : '';
    show(editing ? `Click a text to change it. Enter saves, Esc cancels.${hint}` : '');
  });
  blockType.addEventListener('change', () => {
    const [block, type, page] = [selected, blockType.value, loads];
    queue = queue.then(() => convert(block, type, page));
  });
  undoButton.addEventListener('click', () => { queue = queue.then(undo); });
  reloadButton.addEventListener('click', () => {
    show('');
    reload();
    queue = queue.then(loadHistory);
  });
  historyButton.addEventListener('click', toggleHistory);
  document.getElementById('close-history').addEventListener('click', toggleHistory);
}
