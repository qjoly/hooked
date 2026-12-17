// Runs inside an artifact's page, which hooked's content route serves sandboxed: an opaque origin,
// no access to hooked's API. It makes the page's words editable and hands each change to the
// editor page around it (editor/shell.js), which saves it. server/editor.js injects it, called
// with { version, scope, blockTypes }: the version of the content served, and where to count matches
// ('document' for an HTML page, as the artifacts server does; 'body' for the page hooked renders
// around a Markdown artifact, whose head is not in its source), and the types a Markdown block can
// take, for the shell's picker. The blocks are the elements with `data-block`, their id.
// Inlined in a <script>: never write the closing tag of a script or an HTML comment opener here.
(config) => {
  if (window.parent === window) return;

  const post = (message) => window.parent.postMessage({ source: 'hooked-artifact-frame', ...message }, '*');

  // The artifacts server never matches text inside these, so neither does the count here.
  const CODE = new Set(['SCRIPT', 'STYLE']);
  const textNodes = (root) => {
    const nodes = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!CODE.has(node.parentNode.nodeName)) nodes.push(node);
    }
    return nodes;
  };
  const occurrences = (text, part) => {
    let n = 0;
    for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + part.length)) n++;
    return n;
  };

  let editing = false;
  let active = null; // { element, places, elements, html }: the element being edited, as it was
  let hovered = null;
  let nextId = 1;
  const inFlight = new Map(); // edit id → { element, html }, put back if the save is refused

  const style = document.createElement('style');
  style.textContent = `
    .hooked-edit-hover { outline: 2px dashed #3b82f6 !important; outline-offset: 2px !important; cursor: text !important; }
    .hooked-edit-active { outline: 2px solid #3b82f6 !important; outline-offset: 2px !important; cursor: text !important; }
    .hooked-block-selected { box-shadow: -6px 0 0 -2px #3b82f6 !important; }
    .hooked-edit-saving { opacity: 0.6 !important; }`;

  const editableTarget = (target) => {
    const element = target instanceof Element ? target : target?.parentElement;
    if (!(element instanceof HTMLElement) || CODE.has(element.nodeName)) return null;
    if (element === document.body || element === document.documentElement) return null;
    const hasOwnText = [...element.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.data.trim());
    return hasOwnText ? element : null;
  };

  const setHovered = (element) => {
    if (hovered === element) return;
    hovered?.classList.remove('hooked-edit-hover');
    hovered = element;
    hovered?.classList.add('hooked-edit-hover');
  };

  // The shell shows the type of the selected block, and changes it.
  let selected = null;
  const selectBlock = (element) => {
    if (element === selected) return;
    selected?.classList.remove('hooked-block-selected');
    selected = element;
    selected?.classList.add('hooked-block-selected');
    post({ type: 'block', block: selected && { id: Number(selected.dataset.block), type: selected.dataset.blockType } });
  };

  const begin = (element, x, y) => {
    setHovered(null);
    active = { element, places: textPlaces(element), elements: [...element.querySelectorAll('*')], html: element.innerHTML };
    // plaintext-only: a paste or a typed character stays text, never markup.
    element.setAttribute('contenteditable', 'plaintext-only');
    if (element.contentEditable !== 'plaintext-only') element.setAttribute('contenteditable', 'true');
    element.classList.add('hooked-edit-active');
    element.addEventListener('blur', commit);
    element.addEventListener('keydown', onKey);
    element.focus();
    const caret = document.caretRangeFromPoint?.(x, y);
    if (caret && element.contains(caret.startContainer)) {
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(caret);
    }
  };

  const end = () => {
    const finished = active;
    active = null;
    finished.element.removeEventListener('blur', commit);
    finished.element.removeEventListener('keydown', onKey);
    finished.element.removeAttribute('contenteditable');
    finished.element.classList.remove('hooked-edit-active');
    return finished;
  };

  const cancel = () => {
    const { element, html } = end();
    element.innerHTML = html;
    element.blur();
  };

  // The element's text per place between its tags, in document order. The parser leaves one text
  // node per place, but typing may replace, split or empty it: places are compared, not nodes.
  const textPlaces = (element) => {
    const places = [];
    for (const node of textNodes(element)) {
      let after = node.previousSibling;
      while (after && after.nodeType !== Node.ELEMENT_NODE) after = after.previousSibling;
      const place = places.find((p) => p.parent === node.parentNode && p.after === after);
      if (place) place.text += node.data;
      else places.push({ parent: node.parentNode, after, text: node.data });
    }
    return places;
  };
  const samePlace = (a) => (b) => a.parent === b.parent && a.after === b.after;
  const sum = (texts, part) => texts.reduce((n, text) => n + occurrences(text, part), 0);

  const refuse = (element, html, message) => {
    element.innerHTML = html;
    post({ type: 'error', message });
  };

  function commit() {
    const { element, places, elements, html } = end();
    // A browser may leave a <br> where a text was emptied: it is no change of layout.
    for (const br of element.querySelectorAll('br')) if (!elements.includes(br)) br.remove();
    const now = [...element.querySelectorAll('*')];
    if (now.length !== elements.length || now.some((el, i) => el !== elements[i])) {
      return refuse(element, html, 'Only the words can change here, not the layout: your change was undone.');
    }
    const typedPlaces = textPlaces(element);
    if (typedPlaces.some((place) => !places.some(samePlace(place)))) {
      return refuse(element, html, 'Type inside an existing text: your change was undone.');
    }
    const typed = places.map((place) => {
      const text = typedPlaces.find(samePlace(place))?.text ?? '';
      // A browser types a non-breaking space where a plain one would collapse.
      return place.text.includes('\u00a0') ? text : text.replace(/\u00a0/g, ' ');
    });

    // Where the artifacts server will look for each edit: in the page as the edits before it left
    // it, and as the edits after it have not changed it yet.
    const root = config.scope === 'body' ? document.body : document.documentElement;
    const outside = textNodes(root).filter((node) => !element.contains(node));
    const isBefore = (node) => Boolean(node.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING);
    const textsBefore = outside.filter(isBefore).map((node) => node.data);
    const textsAfter = outside.filter((node) => !isBefore(node)).map((node) => node.data);
    const edits = [];
    for (const [k, place] of places.entries()) {
      if (typed[k] === place.text) continue;
      // Blank text has no stable place to be found at: the page and its source lay it out differently.
      if (!place.text.trim()) return refuse(element, html, 'Type inside an existing text: your change was undone.');
      const oldText = place.text;
      const before = sum([...textsBefore, ...typed.slice(0, k)], oldText);
      const total = before + sum([oldText, ...places.slice(k + 1).map((p) => p.text), ...textsAfter], oldText);
      edits.push(total > 1 ? { oldText, newText: typed[k], occurrence: before + 1 } : { oldText, newText: typed[k] });
    }
    if (edits.length === 0) return;
    const id = nextId++;
    inFlight.set(id, { element, html });
    element.classList.add('hooked-edit-saving');
    post({ type: 'edit', id, edits });
  }

  function onKey(event) {
    if (event.key === 'Enter') {
      event.preventDefault();
      active.element.blur();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancel();
    }
  }

  const setEditing = (on) => {
    editing = on;
    if (!on) {
      active?.element.blur();
      setHovered(null);
      selectBlock(null);
    }
  };

  // Capture phase: while editing, the page's own links, buttons and handlers do not react.
  document.addEventListener('mouseover', (event) => {
    if (editing && !active) setHovered(editableTarget(event.target));
  }, true);
  document.addEventListener('click', (event) => {
    if (!editing || active?.element.contains(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    if (config.blockTypes) selectBlock(event.target.closest?.('[data-block]') ?? null);
    const element = editableTarget(event.target);
    if (element) begin(element, event.clientX, event.clientY);
  }, true);

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    const message = event.data;
    if (message?.source !== 'hooked-artifact-editor') return;
    if (message.type === 'mode') {
      setEditing(message.editing === true);
      // What the page showed before the shell reloaded it.
      if (Number.isFinite(message.scroll)) scrollTo(0, message.scroll);
      if (Number.isInteger(message.block)) selectBlock(document.querySelector(`[data-block="${message.block}"]`));
    } else if (message.type === 'saved' || message.type === 'refused') {
      const saved = inFlight.get(message.id);
      if (!saved) return;
      inFlight.delete(message.id);
      saved.element.classList.remove('hooked-edit-saving');
      if (message.type === 'refused') saved.element.innerHTML = saved.html;
    }
  });

  document.addEventListener('scroll', () => post({ type: 'scroll', scroll: window.scrollY }), { passive: true });

  const ready = () => {
    (document.head || document.documentElement).append(style);
    post({ type: 'ready', version: config.version, blockTypes: config.blockTypes });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready);
  else ready();
}
