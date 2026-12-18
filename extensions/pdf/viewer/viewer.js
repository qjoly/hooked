/*
 * The PDF lens's viewer (api.js `view`). PDF.js draws the pages that come near the screen and
 * lays their text over them, so a selection follows the words; a selected passage, or a zone
 * dragged in Zone mode, becomes a comment. Comments live on the server (api.js `comments`):
 * drafts until Send hands them to the agent in one message, then threads it answers in.
 *
 * Whatever the PDF or a message brings goes into the page as text (textContent), never as HTML:
 * this page has hooked's origin, and its API.
 */
import * as pdfjs from './pdf.min.mjs';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdf.worker.min.mjs', import.meta.url).href;

const CSS_UNITS = pdfjs.PixelsPerInch.PDF_TO_CSS_UNITS;
const ZOOM_STEPS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const POLL_MS = 4000;
// A canvas costs width × height × 4 bytes: pages farther than this many screens are let go.
const KEEP_SCREENS = 3;
// The longest side of a zone's picture, in pixels.
const MAX_PICTURE = 1600;

const { session, path: pdfPath } = document.body.dataset;
const query = new URLSearchParams({ id: session, path: pdfPath });
const $ = (id) => document.getElementById(id);
const main = $('pages');

function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
}

let doc = null;
let base = null; // the first page's size at scale 1, for pages not loaded yet
let scale = 1;
const pages = []; // { num, box, marks, page, size, canvas, text, rendered, rendering, pageText }
let threads = [];
let alive = false;
let focused = null;
let zoning = false;
let composing = null; // the anchor the composer is about
const replyDrafts = new Map(); // thread id → reply being typed, kept across refreshes
const editing = new Set(); // ids of drafts whose text is being edited

function status(text, error = false) {
  $('status').textContent = text || '';
  $('status').classList.toggle('error', error);
}

async function api(method, route, body) {
  const r = method === 'GET'
    ? await fetch(`${route}?${query}`, { cache: 'no-store' })
    : await fetch(route, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: session, ...body }) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

// ── Pages ────────────────────────────────────────────────────────────────────────────────────

function sizePage(p) {
  const s = scale * CSS_UNITS;
  const size = p.size || base;
  p.box.style.width = `${size.width * s}px`;
  p.box.style.height = `${size.height * s}px`;
  // PDF.js sizes the text layer and its glyphs from this variable.
  p.box.style.setProperty('--total-scale-factor', String(s));
}

function layoutPages() {
  for (let num = 1; num <= doc.numPages; num++) {
    const box = el('div', 'page');
    box.dataset.page = String(num);
    const marks = el('div', 'marks');
    box.append(el('span', 'number', String(num)), marks);
    main.append(box);
    const p = { num, box, marks, page: null, size: null, canvas: null, text: null, rendered: null, rendering: false, pageText: null };
    pages.push(p);
    sizePage(p);
  }
}

// PDF.js's selection helper: a block after the text that keeps a drag from selecting the page.
function addEndOfContent(text) {
  const end = el('div', 'endOfContent');
  text.append(end);
  text.addEventListener('mousedown', () => text.classList.add('selecting'));
}
document.addEventListener('pointerup', () => {
  for (const t of document.querySelectorAll('.textLayer.selecting')) t.classList.remove('selecting');
});

async function render(p) {
  if (p.rendered === scale || p.rendering) return;
  p.rendering = true;
  const target = scale;
  try {
    p.page ??= await doc.getPage(p.num);
    const viewport = p.page.getViewport({ scale: target * CSS_UNITS });
    if (!p.size) {
      const v = p.page.getViewport({ scale: 1 });
      p.size = { width: v.width, height: v.height };
      sizePage(p);
    }
    const ratio = window.devicePixelRatio || 1;
    const canvas = el('canvas');
    canvas.width = Math.floor(viewport.width * ratio);
    canvas.height = Math.floor(viewport.height * ratio);
    await p.page.render({ canvas, viewport, transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0] }).promise;
    const text = el('div', 'textLayer');
    await new pdfjs.TextLayer({ textContentSource: p.page.streamTextContent(), container: text, viewport }).render();
    addEndOfContent(text);
    if (target !== scale) return; // zoomed meanwhile: the next pass draws it again
    p.canvas?.remove();
    p.text?.remove();
    p.box.prepend(canvas);
    p.box.insertBefore(text, p.marks);
    Object.assign(p, { canvas, text, rendered: target, pageText: squash(text.textContent) });
    drawMarks();
    renderThreads();
  } catch (e) {
    if (!(e instanceof pdfjs.RenderingCancelledException)) status(`Page ${p.num}: ${e?.message || e}`, true);
  } finally {
    p.rendering = false;
  }
}

function release(p) {
  p.canvas?.remove();
  p.text?.remove();
  Object.assign(p, { canvas: null, text: null, rendered: null });
}

// Draws the pages near the screen, lets go of the far ones.
function renderVisible() {
  if (!doc) return;
  const view = main.getBoundingClientRect();
  for (const p of pages) {
    const r = p.box.getBoundingClientRect();
    const near = r.bottom > view.top - view.height && r.top < view.bottom + view.height;
    const far = r.bottom < view.top - KEEP_SCREENS * view.height || r.top > view.bottom + KEEP_SCREENS * view.height;
    if (near) render(p);
    else if (far && p.canvas) release(p);
  }
}

let frame = 0;
function schedule() {
  if (!frame) frame = requestAnimationFrame(() => { frame = 0; renderVisible(); });
}
main.addEventListener('scroll', schedule, { passive: true });
window.addEventListener('resize', schedule);

function zoom(step) {
  const i = ZOOM_STEPS.findIndex((z) => z >= scale - 0.001);
  const next = ZOOM_STEPS[Math.max(0, Math.min(ZOOM_STEPS.length - 1, (i < 0 ? ZOOM_STEPS.length - 1 : i) + step))];
  if (!doc || next === scale) return;
  const at = main.scrollTop / Math.max(1, main.scrollHeight);
  scale = next;
  for (const p of pages) sizePage(p);
  main.scrollTop = at * main.scrollHeight;
  status(`${Math.round(scale * 100)} %`);
  renderVisible();
}

function fitWidth() {
  const room = main.clientWidth - 48;
  const fit = room / (base.width * CSS_UNITS);
  return Math.max(ZOOM_STEPS[0], Math.min(1.5, fit));
}

async function open() {
  status('Loading…');
  try {
    doc = await pdfjs.getDocument({ url: `file?${query}`, isEvalSupported: false, enableXfa: false }).promise;
  } catch (e) {
    status(e?.name === 'PasswordException' ? 'This PDF needs a password: the lens cannot open it.' : `Cannot open this PDF: ${e?.message || e}`, true);
    return;
  }
  const first = await doc.getPage(1);
  const v = first.getViewport({ scale: 1 });
  base = { width: v.width, height: v.height };
  scale = fitWidth();
  layoutPages();
  Object.assign(pages[0], { page: first, size: base });
  status(`${doc.numPages} page${doc.numPages > 1 ? 's' : ''}`);
  renderVisible();
}

// ── Anchors ──────────────────────────────────────────────────────────────────────────────────

// Text compared without spaces: the text layer splits and joins runs its own way.
const squash = (s) => s.replace(/\s+/g, '').toLowerCase();
const pageOf = (node) => {
  const box = (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement)?.closest('.page');
  return box ? pages[Number(box.dataset.page) - 1] : null;
};

// A passage whose words are no longer on its page: the PDF changed since.
function isStale(t) {
  const p = pages[t.page - 1];
  return !t.zone && !!p?.pageText && !p.pageText.includes(squash(t.quote));
}

// The selection's rectangles as fractions of its page, one per line.
function lineRects(range, box) {
  const b = box.getBoundingClientRect();
  const lines = [];
  for (const r of range.getClientRects()) {
    if (r.width < 1 || r.height < 1 || r.height > b.height * 0.1) continue; // empty runs, the end-of-content block
    const rect = [(r.left - b.left) / b.width, (r.top - b.top) / b.height, r.width / b.width, r.height / b.height];
    if (rect[0] < -0.01 || rect[1] < -0.01 || rect[0] + rect[2] > 1.01 || rect[1] + rect[3] > 1.01) continue;
    const line = lines.find((l) => Math.abs(l[1] - rect[1]) < Math.min(l[3], rect[3]) / 2);
    if (!line) {
      lines.push(rect);
      continue;
    }
    const left = Math.min(line[0], rect[0]);
    const right = Math.max(line[0] + line[2], rect[0] + rect[2]);
    const top = Math.min(line[1], rect[1]);
    const bottom = Math.max(line[1] + line[3], rect[1] + rect[3]);
    line.splice(0, 4, left, top, right - left, bottom - top);
  }
  return lines.map((r) => r.map((n) => Math.min(1, Math.max(0, Number(n.toFixed(5))))));
}

function selectionAnchor() {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const p = pageOf(range.startContainer);
  if (!p || !p.text?.contains(range.startContainer)) return null;
  if (pageOf(range.endContainer) !== p) return { error: 'Select within one page to comment.' };
  const quote = sel.toString().trim();
  const rects = lineRects(range, p.box);
  if (!quote || !rects.length) return null;
  const last = [...range.getClientRects()].filter((r) => r.width >= 1).pop();
  return { page: p.num, quote, rects, x: last?.right ?? 0, y: last?.bottom ?? 0 };
}

function placeFloating(node, x, y) {
  node.hidden = false;
  const w = node.offsetWidth;
  const h = node.offsetHeight;
  node.style.left = `${Math.max(8, Math.min(x, innerWidth - w - 8))}px`;
  node.style.top = `${Math.max(8, Math.min(y + 6, innerHeight - h - 8))}px`;
}

let selected = null;
function updateSelectionButton() {
  const button = $('comment-selection');
  selected = zoning || composing ? null : selectionAnchor();
  if (selected?.error) {
    status(selected.error);
    selected = null;
  }
  if (!selected) {
    button.hidden = true;
    return;
  }
  placeFloating(button, selected.x, selected.y);
}
main.addEventListener('pointerup', () => setTimeout(updateSelectionButton));
main.addEventListener('keyup', updateSelectionButton);
document.addEventListener('selectionchange', () => {
  if (getSelection()?.isCollapsed) $('comment-selection').hidden = true;
});
$('comment-selection').addEventListener('click', () => {
  if (!selected) return;
  const { x, y, ...anchor } = selected;
  $('comment-selection').hidden = true;
  openComposer(anchor, x, y);
});

// ── Zones ────────────────────────────────────────────────────────────────────────────────────

function setZoning(on) {
  zoning = on;
  document.body.classList.toggle('zoning', on);
  $('zone').setAttribute('aria-pressed', String(on));
  if (on) {
    getSelection()?.removeAllRanges();
    status('Drag over a page to pick a zone (Esc to stop).');
  } else {
    status('');
  }
}
$('zone').addEventListener('click', () => setZoning(!zoning));

// The zone as the page drew it: the agent reads the picture, figures included.
function picture(p, [x, y, w, h]) {
  const c = p.canvas;
  if (!c) return null;
  const sx = Math.round(x * c.width);
  const sy = Math.round(y * c.height);
  const sw = Math.max(1, Math.round(w * c.width));
  const sh = Math.max(1, Math.round(h * c.height));
  const k = Math.min(1, MAX_PICTURE / Math.max(sw, sh));
  const out = el('canvas');
  out.width = Math.max(1, Math.round(sw * k));
  out.height = Math.max(1, Math.round(sh * k));
  out.getContext('2d').drawImage(c, sx, sy, sw, sh, 0, 0, out.width, out.height);
  return out.toDataURL('image/png');
}

let drag = null;
main.addEventListener('pointerdown', (e) => {
  if (!zoning || e.button !== 0) return;
  const p = pageOf(e.target);
  if (!p) return;
  e.preventDefault();
  const b = p.box.getBoundingClientRect();
  const box = el('div', 'drawing');
  p.box.append(box);
  drag = { p, b, x0: e.clientX, y0: e.clientY, box };
  main.setPointerCapture(e.pointerId);
});
const dragRect = (e) => {
  const { b, x0, y0 } = drag;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const x1 = clamp(e.clientX, b.left, b.right);
  const y1 = clamp(e.clientY, b.top, b.bottom);
  const left = Math.min(x0, x1) - b.left;
  const top = Math.min(y0, y1) - b.top;
  return [left / b.width, top / b.height, Math.abs(x1 - x0) / b.width, Math.abs(y1 - y0) / b.height];
};
main.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const [x, y, w, h] = dragRect(e);
  Object.assign(drag.box.style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` });
});
main.addEventListener('pointerup', (e) => {
  if (!drag) return;
  const { p, box } = drag;
  const zone = dragRect(e).map((n) => Number(n.toFixed(5)));
  drag = null;
  box.remove();
  if (zone[2] < 0.01 || zone[3] < 0.01) return;
  setZoning(false);
  openComposer({ page: p.num, zone, image: picture(p, zone) }, e.clientX, e.clientY);
});

// ── Composer ─────────────────────────────────────────────────────────────────────────────────

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const anchorLabel = (a) => (a.zone ? `Page ${a.page} · zone` : `Page ${a.page} · “${clip(a.quote.replace(/\s+/g, ' '), 140)}”`);

function openComposer(anchor, x, y) {
  composing = anchor;
  $('composer-anchor').textContent = anchorLabel(anchor);
  $('composer-text').value = '';
  placeFloating($('composer'), x, y);
  $('composer-text').focus();
}

function closeComposer() {
  composing = null;
  $('composer').hidden = true;
}

$('composer-cancel').addEventListener('click', closeComposer);
$('composer-text').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('composer').requestSubmit();
});
$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('composer-text').value.trim();
  if (!composing || !text) return;
  try {
    const { thread } = await api('POST', 'comments', { action: 'add', path: pdfPath, ...composing, text });
    closeComposer();
    getSelection()?.removeAllRanges();
    await refresh(true);
    focusThread(thread.id, { scrollList: true });
  } catch (err) {
    status(err.message, true);
  }
});

// ── Threads ──────────────────────────────────────────────────────────────────────────────────

const topOf = (t) => (t.zone ? t.zone[1] : t.rects[0]?.[1] ?? 0);
const readingOrder = (a, b) => a.page - b.page || topOf(a) - topOf(b);

function drawMarks() {
  for (const p of pages) p.marks.replaceChildren();
  for (const t of threads) {
    const p = pages[t.page - 1];
    if (!p || t.state === 'archived') continue;
    const cls = `mark ${t.state}${t.id === focused ? ' focus' : ''}${isStale(t) ? ' stale' : ''}`;
    for (const [x, y, w, h] of t.zone ? [t.zone] : t.rects) {
      const m = el('div', cls + (t.zone ? ' zone' : ''));
      Object.assign(m.style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` });
      p.marks.append(m);
    }
  }
}

// A click on a page that did not select anything opens the comment under it.
main.addEventListener('click', (e) => {
  if (zoning || !getSelection()?.isCollapsed) return;
  const p = pageOf(e.target);
  if (!p) return;
  const b = p.box.getBoundingClientRect();
  const x = (e.clientX - b.left) / b.width;
  const y = (e.clientY - b.top) / b.height;
  const inside = ([rx, ry, rw, rh]) => x >= rx && x <= rx + rw && y >= ry && y <= ry + rh;
  const hit = threads.find((t) => t.page === p.num && t.state !== 'archived' && (t.zone ? [t.zone] : t.rects).some(inside));
  if (hit) focusThread(hit.id, { scrollList: true });
});

function focusThread(id, { scrollPage = false, scrollList = false } = {}) {
  focused = id;
  drawMarks();
  for (const li of document.querySelectorAll('.thread')) li.classList.toggle('focus', li.dataset.thread === id);
  const t = threads.find((x) => x.id === id);
  if (scrollPage && t) {
    const p = pages[t.page - 1];
    main.scrollTo({ top: p.box.offsetTop + topOf(t) * p.box.offsetHeight - 80, behavior: 'smooth' });
  }
  if (scrollList) document.querySelector(`.thread[data-thread="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function button(label, onClick, { primary = false, disabled = false, title = '' } = {}) {
  const b = el('button', primary ? 'primary' : '', label);
  b.type = 'button';
  b.disabled = disabled;
  if (title) b.title = title;
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick();
  });
  return b;
}

async function act(body) {
  try {
    await api('POST', 'comments', body);
    await refresh(true);
    return true;
  } catch (err) {
    status(err.message, true);
    return false;
  }
}

const NOT_ALIVE = 'The session is not running in hooked: resume it to send.';

function threadItem(t) {
  const li = el('li', `thread ${t.state}${t.id === focused ? ' focus' : ''}`);
  li.dataset.thread = t.id;
  const head = el('header');
  head.append(el('span', '', `p. ${t.page}`), el('span', 'state', { draft: 'draft', sent: 'sent', archived: 'archived' }[t.state]));
  li.append(head);
  li.append(t.zone ? el('blockquote', '', 'A zone of the page') : el('blockquote', '', t.quote));
  if (isStale(t)) li.append(el('div', 'stale-note', 'This text is no longer on the page: the PDF changed since.'));

  if (t.state === 'draft' && editing.has(t.id)) {
    const area = el('textarea');
    area.rows = 3;
    area.value = t.messages[0].text;
    const actions = el('div', 'actions');
    actions.append(
      button('Save', async () => { if (await act({ action: 'edit', threadId: t.id, text: area.value })) editing.delete(t.id); renderThreads(true); }, { primary: true }),
      button('Cancel', () => { editing.delete(t.id); renderThreads(true); }),
    );
    li.append(area, actions);
    return li;
  }
  for (const m of t.messages) {
    const msg = el('div', `message ${m.author}`);
    msg.append(el('span', 'author', m.author === 'agent' ? 'Agent' : 'You'), document.createTextNode(m.text));
    li.append(msg);
  }
  const actions = el('div', 'actions');
  if (t.state === 'draft') {
    actions.append(
      button('Edit', () => { editing.add(t.id); renderThreads(true); }),
      button('Delete', () => act({ action: 'delete', threadId: t.id })),
    );
  } else if (t.state === 'sent') {
    const area = el('textarea');
    area.rows = 2;
    area.placeholder = 'Reply';
    area.value = replyDrafts.get(t.id) || '';
    area.addEventListener('input', () => replyDrafts.set(t.id, area.value));
    area.addEventListener('click', (e) => e.stopPropagation());
    li.append(area);
    actions.append(
      button('Reply', async () => {
        if (await act({ action: 'reply', threadId: t.id, text: area.value })) replyDrafts.delete(t.id);
        renderThreads(true);
      }, { primary: true, disabled: !alive, title: alive ? 'Send this reply to the agent now' : NOT_ALIVE }),
      button('Archive', () => act({ action: 'archive', threadId: t.id, archived: true })),
    );
  } else {
    actions.append(button('Unarchive', () => act({ action: 'archive', threadId: t.id, archived: false })));
  }
  li.append(actions);
  li.addEventListener('click', () => focusThread(t.id, { scrollPage: true }));
  return li;
}

// `force`: even while a box of the list is being typed in (a refresh would take its caret).
function renderThreads(force = false) {
  const typing = document.activeElement?.closest?.('#threads') && document.activeElement.tagName === 'TEXTAREA';
  if (typing && !force) return;
  const open = threads.filter((t) => t.state !== 'archived').sort(readingOrder);
  const archived = threads.filter((t) => t.state === 'archived').sort(readingOrder);
  $('list').replaceChildren(...open.map(threadItem));
  $('archived-list').replaceChildren(...archived.map(threadItem));
  $('archived').hidden = !archived.length;
  $('hint').hidden = open.length > 0;
  const drafts = open.filter((t) => t.state === 'draft').length;
  const send = $('send');
  send.textContent = drafts ? `Send ${drafts} comment${drafts > 1 ? 's' : ''}` : 'Send';
  send.disabled = !drafts || !alive;
  send.title = alive ? 'Send the draft comments to the agent, in one message' : NOT_ALIVE;
  send.classList.toggle('primary', drafts > 0 && alive);
}

let lastSeen = '';
async function refresh(force = false) {
  try {
    const data = await api('GET', 'comments');
    const seen = JSON.stringify(data);
    if (seen === lastSeen && !force) return;
    lastSeen = seen;
    threads = data.threads;
    alive = data.alive;
    drawMarks();
    renderThreads(force);
  } catch (err) {
    status(err.message, true);
  }
}

$('send').addEventListener('click', async () => {
  $('send').disabled = true;
  try {
    const { sent } = await api('POST', 'comments', { action: 'send', path: pdfPath });
    status(`Sent ${sent} comment${sent > 1 ? 's' : ''} to the agent.`);
  } catch (err) {
    status(err.message, true);
  }
  await refresh(true);
});

setInterval(() => {
  if (document.visibilityState === 'visible') refresh();
}, POLL_MS);

// ── Keys ─────────────────────────────────────────────────────────────────────────────────────

$('zoom-in').addEventListener('click', () => zoom(1));
$('zoom-out').addEventListener('click', () => zoom(-1));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (composing) closeComposer();
    else if (zoning) setZoning(false);
    return;
  }
  if (e.target.closest?.('textarea, input') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === '+' || e.key === '=') zoom(1);
  else if (e.key === '-') zoom(-1);
  else if (e.key === 'z' || e.key === 'Z') setZoning(!zoning);
  else return;
  e.preventDefault();
});

open();
refresh(true);
