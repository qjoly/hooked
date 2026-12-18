// Runs inside an HTML artifact's page, before editor/frame.js and like it: sandboxed, injected by
// server/editor.js. It lets a person drag a block of the page, shows where it would land, and
// hands the drop to the editor page around it (editor/shell.js): "this element, before or after
// that one". The artifacts server gave the elements their ids and decides whether the move is
// valid; this script never changes the page, which the shell loads again once the move is saved.
// Inlined in a <script>: never write the closing tag of a script or an HTML comment opener here.
() => {
  if (window.parent === window) return;

  const ID = 'data-artifact-element';
  const START_DISTANCE = 5; // px: below, the press is a click, which edits the text
  const EDGE = 8; // px: that close to the edge of a container, the drop goes next to it, not inside
  const SCROLL_ZONE = 40; // px from the top or the bottom of the window
  const SCROLL_STEP = 12;

  // What a container takes: rows, list items… only go among their own kind. The server has the
  // full rules; this one keeps the marker away from places it would refuse every time.
  const SLOTS = { TBODY: 'row', THEAD: 'row', TFOOT: 'row', TABLE: 'table part', UL: 'item', OL: 'item', MENU: 'item', DL: 'term' };
  const INLINE_BUT_WHOLE = new Set(['IMG', 'PICTURE', 'SVG', 'VIDEO', 'CANVAS', 'IFRAME']);

  const post = (message) => window.parent.postMessage({ source: 'hooked-artifact-frame', ...message }, '*');

  let editing = false;
  let pressed = null; // { x, y, element }: the button is down, not moved far enough yet
  let drag = null; // { element, inner, x, y, drop }: inner, the blocks left to go back to with the down arrow
  let saving = false;
  let ignoreClick = false; // the click that ends a drag

  // Boxes over the page rather than classes on its elements: frame.js puts back the HTML it read.
  const makeBox = (css) => {
    const box = document.createElement('hooked-drag-box');
    box.style.cssText = `all: initial; position: fixed; z-index: 2147483647; pointer-events: none; box-sizing: border-box; display: none; ${css}`;
    return box;
  };
  const blockBox = makeBox('border: 1px dashed #71717a; border-radius: 3px;');
  const dropLine = makeBox('background: #3b82f6; border-radius: 2px;');
  const place = (box, { left, top, width, height }) => {
    Object.assign(box.style, { display: 'block', left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
  };
  const hide = (box) => { box.style.display = 'none'; };
  const showBlock = (element, held) => {
    if (!element) return hide(blockBox);
    const { left, top, width, height } = element.getBoundingClientRect();
    blockBox.style.background = held ? 'rgba(59, 130, 246, 0.18)' : 'transparent';
    place(blockBox, { left: left - 2, top: top - 2, width: width + 4, height: height + 4 });
  };

  const style = document.createElement('style');
  style.textContent = `
    html.hooked-can-drag :not(.hooked-edit-hover) { cursor: grab !important; }
    html.hooked-dragging, html.hooked-dragging * { cursor: grabbing !important; }
    html.hooked-dragging .hooked-edit-hover { outline: none !important; }`;
  const setPageClass = (name, on) => document.documentElement.classList.toggle(name, on);

  const isShown = (element) => {
    const { width, height } = element.getBoundingClientRect();
    return width > 0 && height > 0;
  };
  // A script that copies an element copies its id: the source has only one of them.
  const hasOwnId = (element) => {
    const id = element.getAttribute(ID);
    return /^\d+$/.test(id ?? '') && document.querySelectorAll(`[${ID}="${id}"]`).length === 1;
  };
  const isMovable = (element) => {
    if (!hasOwnId(element) || !isShown(element)) return false;
    // An inline element is part of a sentence: its paragraph is what moves.
    return INLINE_BUT_WHOLE.has(element.nodeName.toUpperCase()) || !/^(inline|contents|none)$/.test(getComputedStyle(element).display);
  };
  const ancestors = (element) => {
    const chain = [];
    for (let node = element; node; node = node.parentElement) chain.push(node);
    return chain;
  };
  const movableAround = (element) => ancestors(element).find(isMovable) ?? null;

  const slotOf = (element) => SLOTS[element.parentElement.nodeName] ?? 'any';
  const fits = (dragged) => (element) => !dragged.contains(element) && isMovable(element) && slotOf(element) === slotOf(dragged);
  const isAlike = (dragged) => (element) => element.nodeName === dragged.nodeName
    && (slotOf(dragged) !== 'any' || (element.className === dragged.className && element.getAttribute('style') === dragged.getAttribute('style')));

  const isBeside = (rect) => (element) => {
    if (!element || !isShown(element)) return false;
    const other = element.getBoundingClientRect();
    return other.top < rect.bottom - 1 && other.bottom > rect.top + 1 && (other.left >= rect.right - 1 || other.right <= rect.left + 1);
  };
  const isInRow = (element) =>
    [element.previousElementSibling, element.nextElementSibling].some(isBeside(element.getBoundingClientRect()));

  const isAtEdge = (x, y) => (element) => {
    const { left, right, top, bottom } = element.getBoundingClientRect();
    return isInRow(element) ? x - left < EDGE || right - x < EDGE : y - top < EDGE || bottom - y < EDGE;
  };
  const nearest = (elements, x, y) => {
    const distance = (element) => {
      const { left, right, top, bottom } = element.getBoundingClientRect();
      return Math.hypot(Math.max(left - x, 0, x - right), Math.max(top - y, 0, y - bottom));
    };
    return elements.map((element) => ({ element, d: distance(element) })).sort((a, b) => a.d - b.d)[0]?.element;
  };
  const hasOwnText = (element) => [...element.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.data.trim());

  // The element the dragged one would land next to: first one like it (a card goes beside cards,
  // not inside one), then the container whose edge is near, then the closest block.
  const findTarget = (dragged, x, y) => {
    const hit = document.elementFromPoint(x, y);
    if (!hit || dragged.contains(hit)) return null;
    const chain = ancestors(hit);
    const targets = chain.filter(fits(dragged));
    const alike = targets.filter(isAlike(dragged));
    const childOf = (container) => nearest([...container.children].filter(fits(dragged)), x, y);
    return alike.find((element) => element.parentElement === dragged.parentElement)
      ?? alike[0]
      ?? targets.findLast(isAtEdge(x, y))
      ?? (hasOwnText(hit) ? null : childOf(hit))
      ?? targets[0]
      ?? chain.map(childOf).find(Boolean)
      ?? null;
  };

  const findDrop = (dragged, x, y) => {
    const target = findTarget(dragged, x, y);
    if (!target) return null;
    const rect = target.getBoundingClientRect();
    const inRow = isInRow(target);
    const side = (inRow ? x < rect.left + rect.width / 2 : y < rect.top + rect.height / 2) ? 'before' : 'after';
    const neighbour = side === 'before' ? target.previousElementSibling : target.nextElementSibling;
    return neighbour === dragged ? null : { target, side, rect, inRow };
  };

  const showDrop = (drop) => {
    if (!drop) return hide(dropLine);
    const { side, rect, inRow } = drop;
    const at = (start, end) => (side === 'before' ? start - 4 : end + 1);
    place(dropLine, inRow
      ? { left: at(rect.left, rect.right), top: rect.top, width: 3, height: rect.height }
      : { left: rect.left, top: at(rect.top, rect.bottom), width: rect.width, height: 3 });
  };

  const refresh = () => {
    drag.drop = findDrop(drag.element, drag.x, drag.y);
    showBlock(drag.element, true);
    showDrop(drag.drop);
  };

  const scrollNearEdge = () => {
    if (!drag) return;
    const step = drag.y < SCROLL_ZONE ? -SCROLL_STEP : drag.y > innerHeight - SCROLL_ZONE ? SCROLL_STEP : 0;
    if (step) {
      scrollBy({ top: step, behavior: 'instant' });
      refresh();
    }
    requestAnimationFrame(scrollNearEdge);
  };

  const begin = (event) => {
    drag = { element: pressed.element, inner: [], x: event.clientX, y: event.clientY, drop: null };
    pressed = null;
    getSelection().removeAllRanges();
    // The moves keep coming when the pointer leaves the frame.
    document.documentElement.setPointerCapture(event.pointerId);
    setPageClass('hooked-dragging', true);
    requestAnimationFrame(scrollNearEdge);
  };

  const clear = () => {
    pressed = drag = null;
    hide(blockBox);
    hide(dropLine);
    setPageClass('hooked-dragging', false);
    setPageClass('hooked-can-drag', false);
  };

  const drop = () => {
    const { element, drop: landing } = drag;
    if (!landing) return clear();
    const idOf = (el) => Number(el.getAttribute(ID));
    drag = null;
    saving = true; // the boxes stay until the shell answers
    setPageClass('hooked-dragging', false);
    post({ type: 'move', move: { element: idOf(element), [landing.side]: idOf(landing.target) } });
  };

  // On the window, in the capture phase: before frame.js and the page's own handlers.
  const listen = (type, handler) => window.addEventListener(type, (event) => { if (editing) handler(event); }, true);
  const stop = (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const isTyping = (target) => Boolean(target.closest?.('.hooked-edit-active'));

  listen('pointerdown', (event) => {
    ignoreClick = false;
    if (saving || !event.isPrimary || event.button !== 0 || event.pointerType === 'touch' || isTyping(event.target)) return;
    const element = movableAround(event.target);
    if (element) pressed = { x: event.clientX, y: event.clientY, element };
    event.stopImmediatePropagation();
  });
  listen('pointermove', (event) => {
    if (pressed && Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) >= START_DISTANCE) begin(event);
    if (!drag) return;
    Object.assign(drag, { x: event.clientX, y: event.clientY });
    event.stopImmediatePropagation();
    refresh();
  });
  listen('pointerup', (event) => {
    pressed = null;
    if (!drag) return;
    event.stopImmediatePropagation();
    ignoreClick = true;
    drop();
  });
  listen('pointercancel', () => { if (pressed || drag) clear(); });
  listen('click', (event) => { if (ignoreClick || saving) stop(event); });
  listen('mouseover', (event) => {
    if (drag || saving) return event.stopImmediatePropagation();
    const element = document.querySelector('.hooked-edit-active') ? null : movableAround(event.target);
    showBlock(element, false);
    setPageClass('hooked-can-drag', Boolean(element));
  });
  listen('scroll', () => { if (!drag && !saving) hide(blockBox); });
  listen('selectstart', (event) => { if (pressed || drag) event.preventDefault(); });
  listen('dragstart', stop);
  listen('keydown', (event) => {
    if (!drag) return;
    if (event.key === 'Escape') {
      stop(event);
      ignoreClick = true;
      return clear();
    }
    const outer = movableAround(drag.element.parentElement);
    if (event.key === 'ArrowUp' && outer) {
      drag.inner.push(drag.element);
      drag.element = outer;
    } else if (event.key === 'ArrowDown' && drag.inner.length) {
      drag.element = drag.inner.pop();
    }
    stop(event);
    refresh();
  });

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || event.data?.source !== 'hooked-artifact-editor') return;
    const message = event.data;
    if (message.type === 'mode') {
      editing = message.editing === true;
      if (!editing && !saving) clear();
    } else if (message.type === 'move-refused') {
      saving = false;
      clear();
    }
  });

  const ready = () => {
    (document.head || document.documentElement).append(style);
    document.documentElement.append(blockBox, dropLine);
    post({ type: 'movable', movable: document.querySelector(`[${ID}]`) !== null });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready);
  else ready();
}
