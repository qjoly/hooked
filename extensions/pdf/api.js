/*
 * /api/pdf: the PDF lens, a web lens (docs/extensions.md) the desktop app draws from `items`.
 *   GET  items?id=            → { items: [{ id, name, detail, url }] }: the session's PDFs on disk
 *   GET  view?id=&path=       → the viewer page (server/viewer.js, viewer/)
 *   GET  file?id=&path=       → the PDF's bytes
 *   GET  assets/<name>        → the viewer's script and styles, and PDF.js
 *   GET  comments?id=&path=   → { threads, alive }
 *   POST comments             { id, action: add | edit | delete | send | reply | archive, … }
 *
 * A PDF is served only if a tool call of the session's transcript names it: hooked may listen on
 * the LAN, so a request never picks an arbitrary file. Paths are compared by realpath, so `..` and
 * symlinks lead nowhere else.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { transcriptPdfs } from './server/transcript.js';
import { createCommentStore, CommentError } from './server/comments.js';
import { asset, viewerCsp, viewerPage } from './server/viewer.js';
import { commentsMessage, threadReplyMessage } from './lib/pdfs.js';

const MAX_PDF = 200 * 1024 * 1024;
const realpath = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};

// Where a PDF sits, for the lens's menu: its folder in the session's project, else from home.
function folderOf(pdfPath, project) {
  const dir = path.dirname(pdfPath);
  if (project) {
    const rel = path.relative(project, dir);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
  }
  const home = os.homedir();
  return dir === home || dir.startsWith(home + path.sep) ? '~' + dir.slice(home.length) : dir;
}

export default (ctx) => {
  const store = createCommentStore(ctx.dataDir);

  // The PDF `pdfPath` names, if the session's transcript does: the path as the transcript gives it
  // (the key of its comments) and the file to read.
  function sessionPdf(sessionId, pdfPath) {
    const s = sessionId ? ctx.findSessionAny(sessionId) : null;
    const real = typeof pdfPath === 'string' && path.isAbsolute(pdfPath) ? realpath(pdfPath) : null;
    if (!s?.file || !real) return null;
    const named = transcriptPdfs(s.file).find((p) => realpath(p.path) === real);
    const st = named ? fs.statSync(real, { throwIfNoEntry: false }) : null;
    return st?.isFile() && st.size <= MAX_PDF ? { session: s, path: named.path, real } : null;
  }

  const params = (request) => new URL(request.url).searchParams;

  // Whether a message can go to the session now: hooked drives it, and no question is waiting
  // (free text would answer the question instead).
  function cannotTakeMessage(sessionId) {
    if (!ctx.agentAlive(sessionId)) return 'the session is not running in hooked: resume it, then send again';
    if (ctx.agentPendingAsk(sessionId)) return 'the session is waiting for an answer: answer it, then send again';
    return null;
  }

  async function deliver(sessionId, text) {
    const { err } = await ctx.toPromise((cb) => ctx.deliverReply(sessionId, text, cb));
    if (err) throw new CommentError(err.code === 400 ? 409 : 502, err.message || String(err));
  }

  const messageContext = (sessionId) => ({ sessionId, engine: ctx.agentSession(sessionId)?.engine, port: ctx.port });

  const actions = {
    add(b) {
      const pdf = sessionPdf(b.id, b.path);
      if (!pdf) throw new CommentError(404, 'PDF not found in this session');
      return { thread: store.add(b.id, pdf.path, b) };
    },
    edit: (b) => ({ thread: store.edit(b.id, b.threadId, b.text) }),
    delete(b) {
      store.remove(b.id, b.threadId);
      return {};
    },
    async send(b) {
      const pdf = sessionPdf(b.id, b.path);
      if (!pdf) throw new CommentError(404, 'PDF not found in this session');
      const threads = store.drafts(b.id, pdf.path);
      if (!threads.length) throw new CommentError(400, 'no comment to send');
      const refused = cannotTakeMessage(b.id);
      if (refused) throw new CommentError(409, refused);
      await deliver(b.id, commentsMessage({ ...messageContext(b.id), file: pdf.path, threads }));
      store.markSent(b.id, threads.map((t) => t.id));
      return { sent: threads.length };
    },
    // The agent's answer lands in the thread; the reader's goes to the agent first, since the
    // thread is already in its context.
    async reply(b) {
      const author = b.author === 'agent' ? 'agent' : 'user';
      if (author === 'user') {
        const thread = store.thread(b.id, b.threadId);
        if (thread.state === 'draft') throw new CommentError(409, 'send the comment before replying to it');
        if (typeof b.text !== 'string' || !b.text.trim()) throw new CommentError(400, 'text required');
        const refused = cannotTakeMessage(b.id);
        if (refused) throw new CommentError(409, refused);
        await deliver(b.id, threadReplyMessage({ ...messageContext(b.id), thread, text: b.text.trim() }));
      }
      return { thread: store.reply(b.id, b.threadId, author, b.text) };
    },
    archive: (b) => ({ thread: store.archive(b.id, b.threadId, b.archived !== false) }),
  };

  return {
    items: {
      GET(request) {
        const id = params(request).get('id');
        if (!id) return ctx.fail(400, 'id required');
        const s = ctx.findSessionAny(id);
        if (!s?.file) return ctx.fail(404, 'session not found');
        const project = s.project || s.cwd || null;
        const items = transcriptPdfs(s.file)
          .filter((p) => {
            try {
              return fs.statSync(p.path).isFile();
            } catch {
              return false;
            }
          })
          .map((p) => ({
            id: p.path,
            name: path.basename(p.path),
            detail: folderOf(p.path, project),
            url: `/api/pdf/view?id=${encodeURIComponent(id)}&path=${encodeURIComponent(p.path)}`,
          }));
        return ctx.json({ items });
      },
    },

    view: {
      GET(request) {
        const q = params(request);
        const pdf = sessionPdf(q.get('id'), q.get('path'));
        if (!pdf) return ctx.fail(404, 'PDF not found in this session');
        const nonce = crypto.randomBytes(16).toString('base64');
        const html = viewerPage({ sessionId: q.get('id'), pdfPath: pdf.path, name: path.basename(pdf.path), nonce });
        return new Response(html, {
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': viewerCsp(nonce) },
        });
      },
    },

    file: {
      GET(request) {
        const q = params(request);
        const pdf = sessionPdf(q.get('id'), q.get('path'));
        if (!pdf) return ctx.fail(404, 'PDF not found in this session');
        return new Response(fs.readFileSync(pdf.real), {
          headers: {
            'content-type': 'application/pdf',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            // Opened on its own, it is a document of no origin: never one of hooked's pages.
            'content-security-policy': 'sandbox',
          },
        });
      },
    },

    'assets/*': {
      GET(request, _ctx, { path: name }) {
        const a = asset(name);
        if (!a) return ctx.fail(404, 'not found');
        const headers = { 'content-type': a.type, 'cache-control': 'no-cache', etag: a.etag };
        if (request.headers.get('if-none-match') === a.etag) return new Response(null, { status: 304, headers });
        return new Response(a.body, { headers });
      },
    },

    comments: {
      GET(request) {
        const q = params(request);
        const pdf = sessionPdf(q.get('id'), q.get('path'));
        if (!pdf) return ctx.fail(404, 'PDF not found in this session');
        return ctx.json({ threads: store.list(q.get('id'), pdf.path), alive: !!ctx.agentAlive(q.get('id')) });
      },
      async POST(request) {
        const b = await ctx.readJson(request);
        if (!b || typeof b.id !== 'string' || !b.id) return ctx.fail(400, 'id required');
        const action = Object.hasOwn(actions, b.action) ? actions[b.action] : null;
        if (!action) return ctx.fail(400, 'unknown action');
        try {
          return ctx.json({ ok: true, ...(await action(b)) });
        } catch (e) {
          if (e instanceof CommentError) return ctx.fail(e.status, e.message);
          throw e;
        }
      },
    },
  };
};
