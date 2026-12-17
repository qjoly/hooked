/**
 * The editor of an artifact's words: the shell page, the editable page in its frame, and the
 * routes that save through the artifacts server.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import apiFactory from '../api.js';

const TOKEN = 'art_test-token';

// Stands in for the artifacts server: versions, and the write routes with their refusals (409 on a
// stale baseVersion, 422 for an edit whose text is "missing").
const initialStore = () => ({
  page: { type: 'html', content: '<html><body><h1>Q3 plan</h1></body></html>', version: 3 },
  notes: { type: 'markdown', content: '# Notes\n\nHello **world**', version: 2 },
  blocks: {
    type: 'markdown', content: '# Plan\n\nGoals', version: 1, blockTypes: ['paragraph', 'heading-1'],
    blocks: [{ id: 0, type: 'heading-1', lines: [{ parts: [{ text: 'Plan', start: 2 }] }] }, { id: 1, type: 'paragraph', lines: [{ parts: [{ text: 'Goals', start: 8 }] }] }],
  },
  logo: { type: 'svg', content: '<svg><text>Logo</text></svg>', version: 1 },
});
const PAGE_HISTORY = [
  { version: 3, at: '2026-01-03T00:00:00.000Z', by: 'user', restoredFrom: 1, change: { before: 'Q4', after: 'Q3' } },
  { version: 2, at: '2026-01-02T00:00:00.000Z', by: 'user', change: { before: 'Q3', after: 'Q4' } },
  { version: 1, at: '2026-01-01T00:00:00.000Z', by: 'agent', change: null },
];
let store;
const requests = [];
let server;
let serverUrl;

function respond(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body });
    const [, slug, sub] = req.url.split('?')[0].match(/^\/api\/artifacts\/([^/]+)(?:\/(raw|restore|history))?$/) || [];
    const artifact = slug && store[decodeURIComponent(slug)];
    if (!artifact || req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(404);
      return res.end('Not Found');
    }
    if (req.method === 'GET' && sub === 'raw') {
      res.writeHead(200, { 'Content-Type': artifact.type === 'svg' ? 'image/svg+xml' : 'text/html' });
      return res.end(artifact.content);
    }
    // Only `page` has a history: the others stand for a server that has no such route.
    if (req.method === 'GET' && sub === 'history') {
      return slug === 'page' ? respond(res, 200, { slug, version: 3, history: PAGE_HISTORY }) : respond(res, 404, { error: 'Not found' });
    }
    if (req.method === 'GET' && !sub) return respond(res, 200, { slug, ...artifact });
    if (body.baseVersion !== artifact.version) return respond(res, 409, { error: 'Version conflict', version: artifact.version });
    if (req.method === 'PATCH' && body.blocks) {
      if (body.blocks[0].id > 1) return respond(res, 422, { error: 'There is no block 9', block: 9 });
      artifact.blocks[body.blocks[0].id].type = body.blocks[0].type;
    } else if (req.method === 'PATCH' && !sub) {
      if (body.move) {
        if (body.move.element === 99) return respond(res, 422, { error: '<li> cannot go in <body>' });
        artifact.version += 1;
        return respond(res, 200, { slug, version: artifact.version });
      }
      if (body.edits[0].oldText === 'missing') return respond(res, 422, { error: 'Edit 0: not found', edit: 0, matches: 0 });
      artifact.content = artifact.content.replace(body.edits[0].oldText, body.edits[0].newText);
    } else if (req.method === 'PUT' && !sub) {
      artifact.content = body.content;
      // Stands for the server reading the source again: an emptied paragraph is no block.
      if (artifact.blocks && !body.content.includes('Goals')) artifact.blocks.pop();
    } else if (!(req.method === 'POST' && sub === 'restore')) {
      return respond(res, 405, { error: 'method not allowed' });
    }
    artifact.version += 1;
    respond(res, 200, { slug, version: artifact.version, updatedAt: '2026-01-01T00:00:00.000Z' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  serverUrl = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => {
  store = initialStore();
  requests.length = 0;
});

const routesWith = (settings) => apiFactory({
  port: 4123,
  settings: () => settings,
  readJson: (request) => request.json().catch(() => null),
  ok: (extra = {}) => Response.json({ ok: true, ...extra }),
  fail: (status, error, extra = {}) => Response.json({ ok: false, ...extra, error }, { status }),
  json: (body) => Response.json(body),
});
const configured = (overrides = {}) => routesWith({ 'universalArtifacts.url': serverUrl, 'universalArtifacts.token': TOKEN, ...overrides });
const get = (route, query, routes = configured()) => routes[route].GET(new Request(`http://hooked.local/api/universal-artifacts/${route}${query}`));
const post = (route, body, routes = configured()) => routes[route].POST(new Request(`http://hooked.local/api/universal-artifacts/${route}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}));

describe('GET /api/universal-artifacts/view', () => {
  it('serves the editor shell: the artifact in a sandboxed frame, only nonce’d scripts', async () => {
    const res = await get('view', '?slug=page');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const csp = res.headers.get('content-security-policy');
    expect(csp).toMatch(/default-src 'none'/);
    expect(csp).toMatch(/frame-src 'self'/);
    const nonce = csp.match(/script-src 'nonce-([^']+)'/)[1];
    const html = await res.text();
    expect(html).toContain('<iframe id="artifact" src="content?slug=page&amp;embed=1" sandbox="allow-scripts allow-popups allow-forms"');
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain('{"slug":"page"}');
    // The shell names the slug only: nothing the agent wrote reaches hooked's origin.
    expect(requests).toEqual([]);
  });

  it('draws a new nonce for every page', async () => {
    const nonceOf = async () => (await get('view', '?slug=page')).headers.get('content-security-policy').match(/nonce-([^']+)/)[1];
    expect(await nonceOf()).not.toBe(await nonceOf());
  });

  it('400 without slug, 404 for a hostile slug', async () => {
    expect((await get('view', '')).status).toBe(400);
    expect((await get('view', '?slug=%3Cscript%3E')).status).toBe(404);
  });
});

describe('GET /api/universal-artifacts/content?embed=1', () => {
  it('serves an HTML page sandboxed, with the editor scripts and its version before </body>', async () => {
    const res = await get('content', '?slug=page&embed=1');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toMatch(/^sandbox /);
    const html = await res.text();
    expect(html).toMatch(/^<html><body><h1>Q3 plan<\/h1><script>\(.*\)\(\{"version":3,"scope":"document"\}\);<\/script><\/body><\/html>$/s);
    expect(html).toContain("'data-artifact-element'");
    expect(requests.map((r) => r.url)).toEqual(['/api/artifacts/page?elementIds=1']);
  });

  it('renders a Markdown page with the editor script, counting matches in its body only', async () => {
    const html = await (await get('content', '?slug=notes&embed=1')).text();
    expect(html).toContain('<strong>world</strong>');
    expect(html).toContain('({"version":2,"scope":"body"});</script></body>');
    expect(html).not.toContain('data-artifact-element');
  });

  it('renders a Markdown page from the blocks of the artifacts server, with the types they can take', async () => {
    const html = await (await get('content', '?slug=blocks&embed=1')).text();
    expect(html).toContain('<h1 data-block="0" data-block-type="heading-1">Plan</h1>\n<p data-block="1" data-block-type="paragraph">Goals</p>');
    expect(html).toContain('({"version":1,"scope":"body","blockTypes":["paragraph","heading-1"]});</script>');
  });

  it('serves an SVG as it is, without the editor', async () => {
    const res = await get('content', '?slug=logo&embed=1');
    expect(res.headers.get('content-type')).toBe('image/svg+xml');
    expect(await res.text()).toBe('<svg><text>Logo</text></svg>');
  });

  it('keeps the editor scripts safe to inline', () => {
    for (const file of ['../editor/frame.js', '../editor/drag.js', '../editor/shell.js']) {
      const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(source).not.toMatch(/<\/script|<!--/i);
    }
  });
});

describe('POST /api/universal-artifacts/edit', () => {
  it('sends the edits of an HTML page to the artifacts server, with the token and the base version', async () => {
    const edits = [{ oldText: 'Q3 plan', newText: 'Q4 plan' }];
    const res = await post('edit', { slug: 'page', baseVersion: 3, edits });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, version: 4 });
    expect(requests.at(-1)).toEqual({ method: 'PATCH', url: '/api/artifacts/page', authorization: `Bearer ${TOKEN}`, body: { baseVersion: 3, edits } });
    expect(store.page.content).toContain('<h1>Q4 plan</h1>');
  });

  it('applies the edits of a Markdown page to its source, and replaces it whole', async () => {
    const res = await post('edit', { slug: 'notes', baseVersion: 2, edits: [{ oldText: 'world', newText: 'there' }] });
    expect(await res.json()).toEqual({ ok: true, version: 3 });
    expect(requests.at(-1)).toMatchObject({ method: 'PUT', body: { baseVersion: 2, content: '# Notes\n\nHello **there**' } });
  });

  it('409 with the current version when the artifact changed since, without sending the edits', async () => {
    const res = await post('edit', { slug: 'page', baseVersion: 2, edits: [{ oldText: 'Q3', newText: 'Q4' }] });
    expect(res.status).toBe(409);
    expect((await res.json()).version).toBe(3);
    expect(requests.map((r) => r.method)).toEqual(['GET']);
  });

  it('422 with the failed edit, from the artifacts server or from the Markdown source', async () => {
    const fromServer = await post('edit', { slug: 'page', baseVersion: 3, edits: [{ oldText: 'missing', newText: 'x' }] });
    expect(fromServer.status).toBe(422);
    expect(await fromServer.json()).toMatchObject({ edit: 0, matches: 0 });

    const fromMarkdown = await post('edit', { slug: 'notes', baseVersion: 2, edits: [{ oldText: 'nowhere', newText: 'x' }] });
    expect(fromMarkdown.status).toBe(422);
    expect(await fromMarkdown.json()).toMatchObject({ edit: 0, matches: 0 });
    expect(store.notes.version).toBe(2);
  });

  it('400 for a body without slug or base version, 404 for a hostile slug, 503 without token', async () => {
    expect((await post('edit', { baseVersion: 3, edits: [] })).status).toBe(400);
    expect((await post('edit', { slug: 'page', edits: [] })).status).toBe(400);
    expect((await post('edit', { slug: '../x', baseVersion: 3, edits: [] })).status).toBe(404);
    expect((await post('edit', { slug: 'page', baseVersion: 3, edits: [] }, configured({ 'universalArtifacts.token': '' }))).status).toBe(503);
    expect(requests).toEqual([]);
  });
});

describe('POST /api/universal-artifacts/edit on a page rendered from blocks', () => {
  it('tells whether the edit left the page with stale blocks', async () => {
    const kept = await post('edit', { slug: 'blocks', baseVersion: 1, edits: [{ oldText: 'Goals', newText: 'Goals of Q3' }] });
    expect(await kept.json()).toEqual({ ok: true, version: 2 });
    store.blocks.blocks[1].lines[0].parts[0].text = 'Goals of Q3';
    const emptied = await post('edit', { slug: 'blocks', baseVersion: 2, edits: [{ oldText: 'Goals of Q3', newText: '' }] });
    expect(await emptied.json()).toEqual({ ok: true, version: 3, stale: true });
  });
});

describe('POST /api/universal-artifacts/convert', () => {
  it('hands the block and its new type to the artifacts server', async () => {
    const res = await post('convert', { slug: 'blocks', baseVersion: 1, block: 1, type: 'heading-1' });
    expect(await res.json()).toEqual({ ok: true, version: 2 });
    expect(requests).toEqual([{ method: 'PATCH', url: '/api/artifacts/blocks', authorization: `Bearer ${TOKEN}`,
      body: { baseVersion: 1, blocks: [{ id: 1, type: 'heading-1' }] } }]);
  });

  it('409 with the current version when stale, 422 when the block cannot convert, 400 without block', async () => {
    const stale = await post('convert', { slug: 'blocks', baseVersion: 9, block: 1, type: 'heading-1' });
    expect([stale.status, (await stale.json()).version]).toEqual([409, 1]);
    expect((await post('convert', { slug: 'blocks', baseVersion: 1, block: 9, type: 'heading-1' })).status).toBe(422);
    expect((await post('convert', { slug: 'blocks', baseVersion: 1, type: 'heading-1' })).status).toBe(400);
  });
});

describe('POST /api/universal-artifacts/edit with a move', () => {
  it('hands the move to the artifacts server, which finds the elements', async () => {
    const move = { element: 3, before: 1 };
    const res = await post('edit', { slug: 'page', baseVersion: 3, move });
    expect(await res.json()).toEqual({ ok: true, version: 4 });
    expect(requests).toEqual([{ method: 'PATCH', url: '/api/artifacts/page', authorization: `Bearer ${TOKEN}`, body: { baseVersion: 3, move } }]);
  });

  it('passes on why the server refused: 422 with its reason, 409 with the current version', async () => {
    const impossible = await post('edit', { slug: 'page', baseVersion: 3, move: { element: 99, after: 1 } });
    expect(impossible.status).toBe(422);
    expect((await impossible.json()).error).toBe('<li> cannot go in <body>');

    const stale = await post('edit', { slug: 'page', baseVersion: 2, move: { element: 3, before: 1 } });
    expect(stale.status).toBe(409);
    expect((await stale.json()).version).toBe(3);
  });
});

describe('POST /api/universal-artifacts/restore', () => {
  it('restores a saved version through the artifacts server', async () => {
    const res = await post('restore', { slug: 'page', version: 2, baseVersion: 3 });
    expect(await res.json()).toEqual({ ok: true, version: 4 });
    expect(requests.at(-1)).toMatchObject({ method: 'POST', url: '/api/artifacts/page/restore', body: { version: 2, baseVersion: 3 } });
  });

  it('409 with the current version when the artifact changed since', async () => {
    const res = await post('restore', { slug: 'page', version: 1, baseVersion: 2 });
    expect(res.status).toBe(409);
    expect((await res.json()).version).toBe(3);
  });

  it('400 without the version to restore', async () => {
    expect((await post('restore', { slug: 'page', baseVersion: 3 })).status).toBe(400);
  });
});

describe('GET /api/universal-artifacts/history', () => {
  it('lists the versions of an artifact and what each changed, newest first', async () => {
    const res = await get('history', '?slug=page');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, version: 3, history: PAGE_HISTORY });
    expect(requests).toEqual([{ method: 'GET', url: '/api/artifacts/page/history', authorization: `Bearer ${TOKEN}`, body: undefined }]);
  });

  it('404 when the artifacts server has no history route', async () => {
    expect((await get('history', '?slug=notes')).status).toBe(404);
  });

  it('400 without slug, 404 for a hostile slug, 503 without token', async () => {
    expect((await get('history', '')).status).toBe(400);
    expect((await get('history', '?slug=..%2Fx')).status).toBe(404);
    expect((await get('history', '?slug=page', configured({ 'universalArtifacts.token': '' }))).status).toBe(503);
    expect(requests).toEqual([]);
  });
});
