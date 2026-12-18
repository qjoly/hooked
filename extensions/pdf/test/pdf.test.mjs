import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pdfsInTranscript } from '../lib/pdfs.js';
import { transcriptPdfs } from '../server/transcript.js';
import routes from '../api.js';

const require = createRequire(import.meta.url);
const tools = require('../tools.cjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-pdf-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const at = (n) => `2026-12-18T10:0${n}:00.000Z`;
const call = (n, name, input, extra = {}) => ({
  type: 'assistant', timestamp: at(n), cwd: '/work/repo',
  message: { role: 'assistant', content: [{ type: 'tool_use', id: 't' + n, name, input }] }, ...extra,
});
const piCall = (n, name, args) => ({
  type: 'message', timestamp: at(n), message: { role: 'assistant', content: [{ type: 'toolCall', id: 'p' + n, name, arguments: args }] },
});

describe('the PDFs of a transcript', () => {
  it('keeps every PDF a tool named, relative ones against the call’s directory, by last mention', () => {
    const rows = [
      call(1, 'Read', { file_path: '/docs/spec.pdf' }),
      call(2, 'Read', { file_path: 'out/report.PDF' }),
      call(3, 'SendUserFile', { files: ['/docs/a.png', '/docs/annex.pdf'] }),
      call(4, 'mcp__hooked__show_pdf', { path: '/docs/spec.pdf', title: 'Spec' }),
      piCall(5, 'hooked_show_pdf', { path: '/pi/notes.pdf' }),
    ];
    expect(pdfsInTranscript(rows)).toEqual([
      { path: '/work/repo/out/report.PDF', at: at(2) },
      { path: '/docs/annex.pdf', at: at(3) },
      { path: '/docs/spec.pdf', at: at(4) },
      { path: '/pi/notes.pdf', at: at(5) },
    ]);
  });

  it('leaves out other files, subagents’ calls and a relative path with no directory', () => {
    const rows = [
      call(1, 'Read', { file_path: '/docs/spec.md' }),
      call(2, 'Bash', { command: 'pandoc -o /docs/out.pdf spec.md' }),
      call(3, 'Read', { file_path: '/side/x.pdf' }, { isSidechain: true }),
      { ...call(4, 'Read', { file_path: 'rel.pdf' }), cwd: undefined },
    ];
    expect(pdfsInTranscript(rows)).toEqual([]);
  });

  it('reads a growing transcript incrementally, and starts over on a shorter one', () => {
    const file = path.join(root, 'grow.jsonl');
    const line = (row) => JSON.stringify(row) + '\n';
    const second = line(call(2, 'Read', { file_path: '/b.pdf' }));
    fs.writeFileSync(file, line(call(1, 'Read', { file_path: '/a.pdf' })) + second.slice(0, 15));
    expect(transcriptPdfs(file).map((p) => p.path)).toEqual(['/a.pdf']);
    fs.appendFileSync(file, second.slice(15));
    expect(transcriptPdfs(file).map((p) => p.path)).toEqual(['/a.pdf', '/b.pdf']);
    fs.writeFileSync(file, line(call(3, 'Read', { file_path: '/c.pdf' })));
    expect(transcriptPdfs(file).map((p) => p.path)).toEqual(['/c.pdf']);
  });
});

// A session whose transcript read one real PDF and named one that is not on disk.
const project = path.join(root, 'project');
fs.mkdirSync(path.join(project, 'docs'), { recursive: true });
const PDF = path.join(project, 'docs', 'spec.pdf');
fs.writeFileSync(PDF, '%PDF-1.4\n%fake\n');
const OTHER = path.join(project, 'docs', 'secret.pdf');
fs.writeFileSync(OTHER, '%PDF-1.4\n%never named\n');
const transcript = path.join(root, 'sess-1.jsonl');
fs.writeFileSync(transcript, [
  call(1, 'Read', { file_path: PDF }),
  call(2, 'Read', { file_path: path.join(project, 'gone.pdf') }),
].map((r) => JSON.stringify(r) + '\n').join(''));

function testCtx() {
  const sent = [];
  const ctx = {
    dataDir: path.join(root, 'data-' + Math.random().toString(16).slice(2)),
    port: 4123,
    alive: true,
    pending: null,
    sent,
    json: (body, init) => Response.json(body, init),
    fail: (status, error) => Response.json({ ok: false, error }, { status }),
    readJson: (r) => r.json().catch(() => null),
    toPromise: (fn) => new Promise((resolve) => fn((err, info) => resolve({ err, info }))),
    findSessionAny: (id) => (id === 'sess-1' ? { id, file: transcript, project } : null),
    agentAlive: () => ctx.alive,
    agentPendingAsk: () => ctx.pending,
    agentSession: () => (ctx.alive ? { engine: 'claude', cwd: project } : null),
    deliverReply: (id, text, cb) => { sent.push({ id, text }); cb(null, { delivered: true }); },
  };
  return ctx;
}

const enc = encodeURIComponent;

describe('routes', () => {
  let ctx;
  let api;
  beforeEach(() => {
    ctx = testCtx();
    api = routes(ctx);
  });
  const GET = (route, url, rest) => api[route].GET(new Request('http://localhost:4123/api/pdf/' + url), ctx, rest);
  const POST = (body) => api.comments.POST(new Request('http://localhost:4123/api/pdf/comments', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }), ctx);

  it('lists the session’s PDFs that are on disk, as pages of the viewer', async () => {
    const r = await GET('items', 'items?id=sess-1');
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      items: [{
        id: PDF,
        name: 'spec.pdf',
        detail: 'docs',
        url: `/api/pdf/view?id=sess-1&path=${enc(PDF)}`,
      }],
    });
    expect((await GET('items', 'items?id=nope')).status).toBe(404);
    expect((await GET('items', 'items')).status).toBe(400);
  });

  it('serves a PDF the session named, and nothing else', async () => {
    const ok = await GET('file', `file?id=sess-1&path=${enc(PDF)}`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('application/pdf');
    expect(await ok.text()).toContain('%fake');
    expect((await GET('file', `file?id=sess-1&path=${enc(OTHER)}`)).status).toBe(404);
    expect((await GET('file', `file?id=sess-1&path=${enc(path.join(project, 'docs', '..', 'docs', 'secret.pdf'))}`)).status).toBe(404);
  });

  it('serves the viewer under a CSP that runs only its own files, never inline code or eval', async () => {
    const r = await GET('view', `view?id=sess-1&path=${enc(PDF)}`);
    expect(r.status).toBe(200);
    const csp = r.headers.get('content-security-policy');
    const nonce = /script-src 'nonce-([^']+)';/.exec(csp)[1];
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toMatch(/unsafe-(eval|inline)/);
    const html = await r.text();
    expect(html).toContain(`<script type="module" nonce="${nonce}" src="assets/viewer.js"></script>`);
    expect(html).not.toMatch(/<script[^>]*>[^<]|<style/);
    expect(html).toContain('<title>spec.pdf</title>');
    expect((await GET('view', `view?id=sess-1&path=${enc(OTHER)}`)).status).toBe(404);
  });

  it('serves only the viewer’s own assets', async () => {
    const js = await GET('assets/*', 'assets/pdf.min.mjs', { path: 'pdf.min.mjs' });
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect((await GET('assets/*', 'assets/viewer.js', { path: 'viewer.js' })).status).toBe(200);
    expect((await GET('assets/*', 'assets/../api.js', { path: '../api.js' })).status).toBe(404);
    expect((await GET('assets/*', 'assets/LICENSE', { path: 'LICENSE' })).status).toBe(404);
  });

  it('keeps comments as drafts, then sends them to the agent in one message', async () => {
    const a = await (await POST({ id: 'sess-1', action: 'add', path: PDF, page: 3, quote: 'the total is 42', rects: [[0.1, 0.2, 0.3, 0.02]], text: 'Should be 41' })).json();
    const b = await (await POST({ id: 'sess-1', action: 'add', path: PDF, page: 5, zone: [0.1, 0.1, 0.5, 0.3], image: 'data:image/png;base64,iVBORw0KGgo=', text: 'Unreadable legend' })).json();
    expect(a.thread).toMatchObject({ page: 3, state: 'draft', messages: [{ author: 'user', text: 'Should be 41' }] });
    expect(fs.readFileSync(b.thread.image).subarray(0, 4).toString('latin1')).toBe('\x89PNG');
    expect(ctx.sent).toEqual([]);

    const sent = await (await POST({ id: 'sess-1', action: 'send', path: PDF })).json();
    expect(sent).toMatchObject({ ok: true, sent: 2 });
    expect(ctx.sent).toHaveLength(1);
    const msg = ctx.sent[0].text;
    expect(msg).toContain(PDF);
    expect(msg).toContain(`[${a.thread.id}] Page 3, on “the total is 42”:\nShould be 41`);
    expect(msg).toContain(`[${b.thread.id}] Page 5, on a zone of the page (picture: ${b.thread.image}):\nUnreadable legend`);
    expect(msg).toContain('mcp__hooked__reply_pdf_comment');
    expect(msg).toContain('"id":"sess-1"');

    const { threads } = await (await GET('comments', `comments?id=sess-1&path=${enc(PDF)}`)).json();
    expect(threads.map((t) => t.state)).toEqual(['sent', 'sent']);
  });

  it('refuses to send while the session cannot take a message', async () => {
    await POST({ id: 'sess-1', action: 'add', path: PDF, page: 1, quote: 'x', text: 'y' });
    ctx.alive = false;
    expect((await POST({ id: 'sess-1', action: 'send', path: PDF })).status).toBe(409);
    ctx.alive = true;
    ctx.pending = { kind: 'question' };
    expect((await POST({ id: 'sess-1', action: 'send', path: PDF })).status).toBe(409);
    expect(ctx.sent).toEqual([]);
  });

  it('takes the agent’s reply in the thread, and sends the reader’s reply on at once', async () => {
    const { thread } = await (await POST({ id: 'sess-1', action: 'add', path: PDF, page: 2, quote: 'Q', text: 'Why?' })).json();
    await POST({ id: 'sess-1', action: 'send', path: PDF });
    await POST({ id: 'sess-1', action: 'reply', threadId: thread.id, author: 'agent', text: 'Fixed in v2' });
    await POST({ id: 'sess-1', action: 'reply', threadId: thread.id, author: 'user', text: 'Thanks, also check p.4' });
    expect(ctx.sent).toHaveLength(2);
    expect(ctx.sent[1].text).toContain(`[${thread.id}]`);
    expect(ctx.sent[1].text).toContain('Thanks, also check p.4');
    const { threads } = await (await GET('comments', `comments?id=sess-1&path=${enc(PDF)}`)).json();
    expect(threads[0].messages.map((m) => [m.author, m.text])).toEqual([
      ['user', 'Why?'], ['agent', 'Fixed in v2'], ['user', 'Thanks, also check p.4'],
    ]);
  });

  it('edits and deletes drafts only, and archives sent threads', async () => {
    const { thread } = await (await POST({ id: 'sess-1', action: 'add', path: PDF, page: 1, quote: 'Q', text: 'first' })).json();
    await POST({ id: 'sess-1', action: 'edit', threadId: thread.id, text: 'second' });
    await POST({ id: 'sess-1', action: 'send', path: PDF });
    expect((await POST({ id: 'sess-1', action: 'edit', threadId: thread.id, text: 'third' })).status).toBe(409);
    expect((await POST({ id: 'sess-1', action: 'delete', threadId: thread.id })).status).toBe(409);
    await POST({ id: 'sess-1', action: 'archive', threadId: thread.id, archived: true });
    const { threads } = await (await GET('comments', `comments?id=sess-1&path=${enc(PDF)}`)).json();
    expect(threads[0]).toMatchObject({ state: 'archived', messages: [{ text: 'second' }] });
  });

  it('refuses a comment on a PDF the session never named, or with no text', async () => {
    expect((await POST({ id: 'sess-1', action: 'add', path: OTHER, page: 1, quote: 'Q', text: 'x' })).status).toBe(404);
    expect((await POST({ id: 'sess-1', action: 'add', path: PDF, page: 1, quote: 'Q', text: '  ' })).status).toBe(400);
    expect((await POST({ id: 'sess-1', action: 'add', path: PDF, page: 0, quote: 'Q', text: 'x' })).status).toBe(400);
  });
});

describe('agent tools', () => {
  const posted = [];
  const h = { httpRequest: async (method, url, body) => { posted.push({ method, url, body }); return { ok: true, status: 200, data: { ok: true } }; } };
  const byName = Object.fromEntries(tools(h).tools.map((t) => [t.name, t]));

  it('shows a PDF that exists, and refuses anything else', () => {
    expect(byName.show_pdf.run({ path: PDF })).toMatchObject({ ok: true });
    expect(byName.show_pdf.run({ path: 'docs/spec.pdf' }).error).toContain('absolute path');
    expect(byName.show_pdf.run({ path: path.join(project, 'nope.pdf') }).error).toContain('not found');
    expect(byName.show_pdf.run({ path: transcript }).error).toContain('not a PDF');
  });

  it('posts a reply to the thread as the agent', async () => {
    await byName.reply_pdf_comment.run({ id: 'sess-1', thread_id: 't1', text: 'Done' });
    expect(posted).toEqual([{ method: 'POST', url: '/api/pdf/comments', body: { id: 'sess-1', action: 'reply', threadId: 't1', author: 'agent', text: 'Done' } }]);
  });
});
