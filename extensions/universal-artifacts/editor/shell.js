// The page the apps open for a universal artifact (api.js `view`): the artifact in a sandboxed
// frame, and a bar to edit its words. The frame's script (editor/frame.js) hands each change over;
// this page saves it through hooked's API, which holds the artifacts server's token. Called with
// { slug }. The frame runs the agent's scripts too, so a message from it is only ever an edit of
// this artifact, which the agent can make anyway: undo and reload stay on this page's buttons.
(config) => {
  const frame = document.getElementById('artifact');
  const bar = document.getElementById('bar');
  const editButton = document.getElementById('edit');
  const undoButton = document.getElementById('undo');
  const reloadButton = document.getElementById('reload');
  const status = document.getElementById('status');

  let version = null; // the version the frame shows: the baseVersion of the next save
  let editing = false;
  const undoable = []; // the version before each save, newest last
  let queue = Promise.resolve(); // one save or undo at a time, each on the version the previous left

  const send = (message) => frame.contentWindow?.postMessage({ source: 'hooked-artifact-editor', ...message }, '*');
  const show = (text, tone = '') => {
    status.textContent = text;
    status.dataset.tone = tone;
  };

  const call = async (route, body) => {
    try {
      const response = await fetch(`/api/universal-artifacts/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: response.status, ...(await response.json().catch(() => ({}))) };
    } catch {
      return { status: 0, ok: false, error: 'hooked cannot be reached' };
    }
  };

  const reload = () => {
    version = null;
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
    const answer = await call('edit', { slug: config.slug, baseVersion: version, edits });
    if (answer.ok) {
      undoable.push(version);
      version = answer.version;
      undoButton.hidden = false;
      send({ type: 'saved', id });
      return show(`Saved, version ${version}`);
    }
    send({ type: 'refused', id });
    if (answer.status === 409) return conflict();
    show(answer.status === 422
      ? 'This text is not in the source as written (a script may write it): your change was undone.'
      : `Not saved: ${answer.error || `HTTP ${answer.status}`}`, 'error');
  };

  const undo = async () => {
    const previous = undoable.at(-1);
    if (previous === undefined || version === null) return;
    show('Undoing…');
    const answer = await call('restore', { slug: config.slug, version: previous, baseVersion: version });
    if (answer.ok) {
      undoable.pop();
      undoButton.hidden = undoable.length === 0;
      show(`Undone, version ${answer.version}`);
      return reload();
    }
    if (answer.status === 409) return conflict();
    show(`Not undone: ${answer.error || `HTTP ${answer.status}`}`, 'error');
  };

  window.addEventListener('message', (event) => {
    if (event.source !== frame.contentWindow) return;
    const message = event.data;
    if (message?.source !== 'hooked-artifact-frame') return;
    if (message.type === 'ready' && Number.isInteger(message.version)) {
      version = message.version;
      bar.hidden = false;
      send({ type: 'mode', editing });
    } else if (message.type === 'edit') {
      queue = queue.then(() => save(message));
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
    show(editing ? 'Click a text to change it. Enter saves, Esc cancels.' : '');
  });
  undoButton.addEventListener('click', () => { queue = queue.then(undo); });
  reloadButton.addEventListener('click', () => {
    show('');
    reload();
  });
}
