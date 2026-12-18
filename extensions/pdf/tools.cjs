/*
 * The PDF extension's agent tools: show_pdf opens a PDF in the session's PDF lens, where the
 * reader comments on it; reply_pdf_comment answers one of those comments in its thread. Served
 * after the core tools (no `after`): adding them changes no other tool's place.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_PDF = 200 * 1024 * 1024;

module.exports = (h) => ({ tools: [
  {
    name: 'show_pdf',
    description:
      'Opens a PDF in the PDF lens of this session in hooked, for the user to read and comment on. ' +
      'Use it on a PDF you produced or that the user should look at. Their comments come back to ' +
      'you as a message, each with a thread id to answer with reply_pdf_comment.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path of the PDF' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    run: (a) => {
      const f = a && a.path;
      if (typeof f !== 'string' || !path.isAbsolute(f)) return { error: `${f}: an absolute path is expected` };
      if (path.extname(f).toLowerCase() !== '.pdf') return { error: `${f}: not a PDF` };
      let st;
      try { st = fs.statSync(f); } catch (_) { return { error: `${f}: file not found` }; }
      if (!st.isFile() || st.size > MAX_PDF) return { error: `${f}: not a file of at most 200 MB` };
      return { ok: true, data: 'Shown to the user in the PDF lens. Their comments will come as a message.' };
    },
  },
  {
    name: 'reply_pdf_comment',
    description:
      'Answers a comment the user left on a PDF in hooked, in its thread: what you did, or why not. ' +
      'Use it when a message lists PDF comments with their thread ids: one short reply per comment. ' +
      'The thread stays open: archiving it is the user\'s decision.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'session id (given in the message)' },
        thread_id: { type: 'string', description: 'thread id (given in brackets in the message)' },
        text: { type: 'string', description: 'the reply, in Markdown' },
      },
      required: ['id', 'thread_id', 'text'],
      additionalProperties: false,
    },
    run: (a) => h.httpRequest('POST', '/api/pdf/comments', { id: a.id, action: 'reply', threadId: a.thread_id, author: 'agent', text: a.text }),
  },
] });
