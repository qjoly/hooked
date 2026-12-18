/*
 * The comment threads of a session's PDFs, one JSON file per session in the extension's data dir
 * (on the server, not in the page: the agent writes its replies here, and every app sees the same
 * threads). A thread is an anchor on a page, either a passage (`quote`, `rects`) or a zone
 * (`zone`, `image`), plus its messages. It is born a `draft`, leaves with the batch (`sent`), and
 * only the reader archives it: the agent answers, it never closes.
 *
 * Rectangles are [x, y, width, height] as fractions of the page, so they hold at any zoom.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_THREADS = 300; // per session
const MAX_MESSAGES = 50; // per thread
const MAX_TEXT = 20000;
const MAX_QUOTE = 4000;
const MAX_RECTS = 200;
const MAX_IMAGE = 4 * 1024 * 1024;
const PNG_DATA_URL = /^data:image\/png;base64,([A-Za-z0-9+/]+=*)$/;
const SESSION_ID = /^[A-Za-z0-9._:-]+$/;

export class CommentError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const isFraction = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
const isRect = (r) => Array.isArray(r) && r.length === 4 && r.every(isFraction);

function cleanText(text) {
  if (typeof text !== 'string' || !text.trim()) throw new CommentError(400, 'text required');
  return text.trim().slice(0, MAX_TEXT);
}

// A passage (quote and the rectangles of its lines) or a zone, on a page.
function cleanAnchor({ page, quote, rects, zone }) {
  if (!Number.isInteger(page) || page < 1) throw new CommentError(400, 'page must be a page number');
  if (zone != null) {
    if (!isRect(zone)) throw new CommentError(400, 'zone must be [x, y, width, height] in fractions of the page');
    return { page, quote: '', rects: [], zone };
  }
  if (typeof quote !== 'string' || !quote.trim()) throw new CommentError(400, 'quote or zone required');
  const lines = Array.isArray(rects) ? rects.filter(isRect).slice(0, MAX_RECTS) : [];
  return { page, quote: quote.slice(0, MAX_QUOTE), rects: lines, zone: null };
}

export function createCommentStore(dataDir) {
  const fileOf = (sessionId) => {
    if (!SESSION_ID.test(sessionId || '')) throw new CommentError(400, 'invalid session id');
    return path.join(dataDir, 'comments', sessionId + '.json');
  };
  const read = (sessionId) => {
    try {
      const doc = JSON.parse(fs.readFileSync(fileOf(sessionId), 'utf8'));
      return Array.isArray(doc?.threads) ? doc.threads : [];
    } catch (e) {
      if (e instanceof CommentError) throw e;
      return [];
    }
  };
  const write = (sessionId, threads) => {
    const file = fileOf(sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify({ threads }, null, 1));
    fs.renameSync(file + '.tmp', file);
  };
  const find = (threads, threadId) => {
    const t = threads.find((x) => x.id === threadId);
    if (!t) throw new CommentError(404, 'thread not found');
    return t;
  };
  // A zone's picture, cropped by the page from its own rendering: the agent reads it as an image.
  const savePicture = (sessionId, threadId, dataUrl) => {
    const m = PNG_DATA_URL.exec(typeof dataUrl === 'string' ? dataUrl : '');
    if (!m) throw new CommentError(400, 'image must be a PNG data URL');
    const png = Buffer.from(m[1], 'base64');
    if (png.length > MAX_IMAGE) throw new CommentError(413, 'image too large');
    const file = path.join(dataDir, 'zones', sessionId, threadId + '.png');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, png);
    return file;
  };

  return {
    list(sessionId, pdfPath) {
      return read(sessionId).filter((t) => t.path === pdfPath);
    },

    add(sessionId, pdfPath, input) {
      const threads = read(sessionId);
      if (threads.length >= MAX_THREADS) throw new CommentError(409, `at most ${MAX_THREADS} comments per session`);
      const anchor = cleanAnchor(input);
      const text = cleanText(input.text);
      const id = 't' + crypto.randomBytes(4).toString('hex');
      const image = anchor.zone && input.image != null ? savePicture(sessionId, id, input.image) : null;
      const at = new Date().toISOString();
      const thread = { id, path: pdfPath, ...anchor, image, state: 'draft', at, messages: [{ author: 'user', text, at }] };
      threads.push(thread);
      write(sessionId, threads);
      return thread;
    },

    edit(sessionId, threadId, text) {
      const threads = read(sessionId);
      const t = find(threads, threadId);
      if (t.state !== 'draft') throw new CommentError(409, 'only a comment not sent yet can be edited');
      t.messages[0].text = cleanText(text);
      write(sessionId, threads);
      return t;
    },

    remove(sessionId, threadId) {
      const threads = read(sessionId);
      const t = find(threads, threadId);
      if (t.state !== 'draft') throw new CommentError(409, 'only a comment not sent yet can be deleted');
      if (t.image) fs.rmSync(t.image, { force: true });
      write(sessionId, threads.filter((x) => x !== t));
    },

    drafts(sessionId, pdfPath) {
      return read(sessionId).filter((t) => t.path === pdfPath && t.state === 'draft');
    },

    markSent(sessionId, threadIds) {
      const threads = read(sessionId);
      for (const t of threads) if (threadIds.includes(t.id) && t.state === 'draft') t.state = 'sent';
      write(sessionId, threads);
    },

    thread(sessionId, threadId) {
      return find(read(sessionId), threadId);
    },

    reply(sessionId, threadId, author, text) {
      const threads = read(sessionId);
      const t = find(threads, threadId);
      if (t.messages.length >= MAX_MESSAGES) throw new CommentError(409, `at most ${MAX_MESSAGES} messages per thread`);
      t.messages.push({ author, text: cleanText(text), at: new Date().toISOString() });
      write(sessionId, threads);
      return t;
    },

    archive(sessionId, threadId, archived) {
      const threads = read(sessionId);
      const t = find(threads, threadId);
      if (t.state === 'draft') throw new CommentError(409, 'a comment not sent yet is deleted, not archived');
      t.state = archived ? 'archived' : 'sent';
      write(sessionId, threads);
      return t;
    },
  };
}
