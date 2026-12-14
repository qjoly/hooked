/**
 * Tests for Universal Artifacts extension.
 * Characterization tests for tool call detection and artifact extraction.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { universalArtifactScanner, getArtifactInfoFromToolUse, isArtifactsTool, artifactViewUrl, DEFAULT_HOOKED_PORT } from '../lib/artifacts.js';
import { getArtifactPart } from '../server/index.js';
import { transcriptUniversalArtifacts } from '../server/transcript.js';
import apiFactory from '../api.js';

const PROXY = (slug, port = DEFAULT_HOOKED_PORT) =>
  `http://127.0.0.1:${port}/api/universal-artifacts/content?slug=${encodeURIComponent(slug)}`;

// Sample transcript rows for testing
const createToolUseRow = (toolName, input, id = 'tu_1', timestamp = '2024-01-01T00:00:00.000Z') => ({
  type: 'assistant',
  message: {
    content: [
      {
        type: 'tool_use',
        name: toolName,
        input,
        id,
      },
    ],
  },
  timestamp,
  uuid: 'uuid_1',
  isSidechain: false,
});

const createToolResultRow = (toolUseId, result, timestamp = '2024-01-01T00:00:01.000Z') => ({
  type: 'user',
  message: {
    content: [
      {
        type: 'tool_result',
        tool_use_id: toolUseId,
        content: result,
      },
    ],
  },
  toolUseResult: result,
  timestamp,
  uuid: 'uuid_2',
  isSidechain: false,
});

// What Claude Code records for an MCP tool that returns structured content, as the artifacts
// server does: the result as JSON text, both in toolUseResult and in the block's content.
const claudeCodeMcpResultRow = (toolUseId, result, timestamp = '2024-01-01T00:00:01.000Z') => {
  const text = JSON.stringify(result);
  return {
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: text }] },
    toolUseResult: text,
    mcpMeta: { structuredContent: result },
    timestamp,
    isSidechain: false,
  };
};

describe('Universal Artifacts Extension', () => {
  describe('isArtifactsTool', () => {
    it('should identify artifacts_create as artifacts tool', () => {
      expect(isArtifactsTool('artifacts_create')).toBe(true);
    });

    it('should identify artifacts_update as artifacts tool', () => {
      expect(isArtifactsTool('artifacts_update')).toBe(true);
    });

    it('identifies artifacts_open and artifacts_get, which also name one artifact, but not artifacts_list', () => {
      expect(isArtifactsTool('mcp__artifacts__artifacts_open')).toBe(true);
      expect(isArtifactsTool('mcp__artifacts__artifacts_get')).toBe(true);
      expect(isArtifactsTool('mcp__artifacts__artifacts_list')).toBe(false);
    });

    it('should identify MCP-prefixed names (mcp__<server>__<tool>) as artifacts tools', () => {
      expect(isArtifactsTool('mcp__artifacts__artifacts_create')).toBe(true);
      expect(isArtifactsTool('mcp__artifacts__artifacts_update')).toBe(true);
      expect(isArtifactsTool('mcp__other__artifacts_create')).toBe(true);
      expect(isArtifactsTool('mcp__artifacts__read_file')).toBe(false);
    });

    it('should not identify other tools as artifacts tools', () => {
      expect(isArtifactsTool('Write')).toBe(false);
      expect(isArtifactsTool('Bash')).toBe(false);
      expect(isArtifactsTool('Artifact')).toBe(false);
      expect(isArtifactsTool('')).toBe(false);
    });
  });

  describe('getArtifactInfoFromToolUse', () => {
    it('should extract info from artifacts_create with slug in result', () => {
      const input = { name: 'Test Artifact', type: 'html', content: '<h1>Hello</h1>' };
      const result = { slug: 'test-123', url: 'http://example.com/test-123' };
      
      const info = getArtifactInfoFromToolUse('artifacts_create', input, result);
      
      expect(info).toEqual({
        slug: 'test-123',
        type: 'html',
        name: 'Test Artifact',
        url: 'http://example.com/test-123',
      });
    });

    it('should extract info from artifacts_update with slug in input', () => {
      const input = { slug: 'test-456', content: '<p>Updated</p>' };
      const result = { slug: 'test-456', version: 2 };
      
      const info = getArtifactInfoFromToolUse('artifacts_update', input, result);
      
      expect(info).toEqual({
        slug: 'test-456',
        type: 'unknown',
        name: 'test-456',
      });
    });

    it('should handle missing slug gracefully', () => {
      const input = { name: 'Test', type: 'markdown' };
      const result = { url: 'http://example.com/test' };
      
      const info = getArtifactInfoFromToolUse('artifacts_create', input, result);
      
      expect(info).toBeNull();
    });

    it('should handle non-artifacts tools gracefully', () => {
      const input = { file_path: '/tmp/test.txt', content: 'hello' };
      const result = { success: true };
      
      const info = getArtifactInfoFromToolUse('Write', input, result);
      
      expect(info).toBeNull();
    });

    it('should use input slug if result slug is missing', () => {
      const input = { slug: 'input-slug', name: 'Test', type: 'svg', content: '<svg></svg>' };
      const result = { url: 'http://example.com/input-slug' };
      
      const info = getArtifactInfoFromToolUse('artifacts_create', input, result);
      
      expect(info).toEqual({
        slug: 'input-slug',
        type: 'svg',
        name: 'Test',
        url: 'http://example.com/input-slug',
      });
    });

    it('should cap name at 200 characters', () => {
      const longName = 'a'.repeat(300);
      const input = { name: longName, type: 'html', content: '<h1>Test</h1>' };
      const result = { slug: 'test-789' };
      
      const info = getArtifactInfoFromToolUse('artifacts_create', input, result);
      
      expect(info.name.length).toBeLessThanOrEqual(200);
      expect(info.name).toBe(longName.slice(0, 200));
    });
  });

  describe('universalArtifactScanner', () => {
    it('should detect artifacts_create tool calls', () => {
      const scanner = universalArtifactScanner();
      
      const toolUseRow = createToolUseRow('artifacts_create', {
        name: 'My Document',
        type: 'markdown',
        content: '# Hello',
      }, 'tu_create');
      
      const toolResultRow = createToolResultRow('tu_create', {
        slug: 'doc-123',
        url: 'http://example.com/doc-123',
      });
      
      scanner.feed(toolUseRow);
      scanner.feed(toolResultRow);
      
      const artifacts = scanner.list();
      
      expect(artifacts.length).toBe(1);
      expect(artifacts[0].slug).toBe('doc-123');
      expect(artifacts[0].name).toBe('My Document');
      expect(artifacts[0].type).toBe('markdown');
      expect(artifacts[0].toolName).toBe('artifacts_create');
    });

    it('should detect MCP-prefixed tool calls (mcp__artifacts__artifacts_create)', () => {
      const scanner = universalArtifactScanner();

      const toolUseRow = createToolUseRow('mcp__artifacts__artifacts_create', {
        name: 'From pi session',
        type: 'html',
        content: '<h1>hi</h1>',
      }, 'tu_mcp_create');

      const toolResultRow = createToolResultRow('tu_mcp_create', {
        slug: 'from-pi',
        url: 'http://127.0.0.1:4790/artifact/from-pi',
      });

      scanner.feed(toolUseRow);
      scanner.feed(toolResultRow);

      const artifacts = scanner.list();

      expect(artifacts.length).toBe(1);
      expect(artifacts[0].slug).toBe('from-pi');
    });

    it('should detect pi-format rows (toolCall/arguments + message-level toolResult)', () => {
      const scanner = universalArtifactScanner();

      // pi transcript: rows are `type: "message"` with the role on message; tool calls
      // are `toolCall` blocks (arguments, not input)
      scanner.feed({
        type: 'message',
        timestamp: '2024-01-01T00:00:00.500Z',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'tu_pi_1', name: 'mcp__artifacts__artifacts_create', arguments: { name: 'Pi row', type: 'html', content: '<h1>hi</h1>' } }],
        },
      });
      // pi transcript: the result is a whole `toolResult` message (toolCallId at message
      // level, no row.toolUseResult, result as a JSON text block)
      scanner.feed({
        type: 'message',
        timestamp: '2024-01-01T00:00:02.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'tu_pi_1',
          toolName: 'mcp__artifacts__artifacts_create',
          content: [{ type: 'text', text: JSON.stringify({ slug: 'pi-slug', url: 'http://127.0.0.1:4790/artifact/pi-slug' }) }],
        },
      });

      const artifacts = scanner.list();

      expect(artifacts.length).toBe(1);
      expect(artifacts[0].slug).toBe('pi-slug');
      expect(artifacts[0].name).toBe('Pi row');
    });

    it('reads Claude Code MCP results recorded as JSON text (create, then update)', () => {
      const scanner = universalArtifactScanner();
      scanner.feed(createToolUseRow('mcp__artifacts__artifacts_create', { name: 'Compat check', type: 'markdown', content: '# Hello' }, 'tu_c'));
      scanner.feed(claudeCodeMcpResultRow('tu_c', { slug: 'compat-check', url: '/app/artifacts/compat-check' }));
      scanner.feed(createToolUseRow('mcp__artifacts__artifacts_update', { slug: 'compat-check', content: '# Hello v2' }, 'tu_u', '2024-01-01T00:00:02.000Z'));
      scanner.feed(claudeCodeMcpResultRow('tu_u', { slug: 'compat-check', version: 1 }, '2024-01-01T00:00:03.000Z'));

      expect(scanner.list()).toEqual([
        { slug: 'compat-check', type: 'markdown', name: 'Compat check', toolName: 'mcp__artifacts__artifacts_update', at: '2024-01-01T00:00:03.000Z' },
      ]);
    });

    it('lists an artifact the session only opened, under its slug, its name and type unknown', () => {
      const scanner = universalArtifactScanner();
      scanner.feed(createToolUseRow('mcp__artifacts__artifacts_open', { slug: 'deck' }, 'tu_o'));
      scanner.feed(claudeCodeMcpResultRow('tu_o', { url: '/app/artifacts/deck' }));

      expect(scanner.list()).toEqual([
        { slug: 'deck', type: 'unknown', name: 'deck', toolName: 'mcp__artifacts__artifacts_open', at: '2024-01-01T00:00:01.000Z' },
      ]);
    });

    it('takes the name and type of an artifact the session read from the artifacts_get result', () => {
      const scanner = universalArtifactScanner();
      scanner.feed(createToolUseRow('mcp__artifacts__artifacts_get', { slug: 'notes' }, 'tu_g'));
      scanner.feed(claudeCodeMcpResultRow('tu_g', { slug: 'notes', name: 'Notes', type: 'markdown', content: '# Notes', version: 1 }));

      expect(scanner.list()).toMatchObject([{ slug: 'notes', type: 'markdown', name: 'Notes' }]);
    });

    it('does not list an artifact the server could not open', () => {
      const scanner = universalArtifactScanner();
      scanner.feed(createToolUseRow('mcp__artifacts__artifacts_open', { slug: 'gone' }, 'tu_o'));
      const failed = createToolResultRow('tu_o', 'MCP error -32603: Artifact not found: gone');
      failed.message.content[0].is_error = true;
      scanner.feed(failed);

      expect(scanner.list()).toEqual([]);
    });

    it('reads results recorded as text content blocks (MCP servers without structured content)', () => {
      const scanner = universalArtifactScanner();
      scanner.feed(createToolUseRow('mcp__artifacts__artifacts_create', { name: 'Blocks', type: 'html', content: '<p/>' }, 'tu_b'));
      scanner.feed(createToolResultRow('tu_b', [{ type: 'text', text: JSON.stringify({ slug: 'blocks' }) }]));

      expect(scanner.list().map((a) => a.slug)).toEqual(['blocks']);
    });

    it('should detect artifacts_update tool calls', () => {
      const scanner = universalArtifactScanner();
      
      const toolUseRow = createToolUseRow('artifacts_update', {
        slug: 'doc-456',
        content: '# Updated',
      }, 'tu_update');
      
      const toolResultRow = createToolResultRow('tu_update', {
        slug: 'doc-456',
        version: 2,
      });
      
      scanner.feed(toolUseRow);
      scanner.feed(toolResultRow);
      
      const artifacts = scanner.list();
      
      expect(artifacts.length).toBe(1);
      expect(artifacts[0].slug).toBe('doc-456');
      expect(artifacts[0].toolName).toBe('artifacts_update');
    });

    it('should sort artifacts by timestamp', () => {
      const scanner = universalArtifactScanner();
      
      // First artifact (earlier timestamp)
      const toolUseRow1 = createToolUseRow('artifacts_create', {
        name: 'First',
        type: 'html',
        content: '<h1>First</h1>',
      }, 'tu_1', '2024-01-01T00:00:00.000Z');
      const toolResultRow1 = createToolResultRow('tu_1', {
        slug: 'first',
      }, '2024-01-01T00:00:01.000Z');
      
      // Second artifact (later timestamp)
      const toolUseRow2 = createToolUseRow('artifacts_create', {
        name: 'Second',
        type: 'html',
        content: '<h1>Second</h1>',
      }, 'tu_2', '2024-01-01T00:01:00.000Z');
      const toolResultRow2 = createToolResultRow('tu_2', {
        slug: 'second',
      }, '2024-01-01T00:01:01.000Z');
      
      scanner.feed(toolUseRow1);
      scanner.feed(toolResultRow1);
      scanner.feed(toolUseRow2);
      scanner.feed(toolResultRow2);
      
      const artifacts = scanner.list();
      
      expect(artifacts.length).toBe(2);
      expect(artifacts[0].slug).toBe('first');
      expect(artifacts[1].slug).toBe('second');
    });

    it('should ignore non-artifacts tool calls', () => {
      const scanner = universalArtifactScanner();
      
      const writeRow = createToolUseRow('Write', {
        file_path: '/tmp/test.txt',
        content: 'hello',
      }, 'tu_write');
      
      const writeResultRow = createToolResultRow('tu_write', { success: true });
      
      scanner.feed(writeRow);
      scanner.feed(writeResultRow);
      
      const artifacts = scanner.list();
      
      expect(artifacts.length).toBe(0);
    });

    it('should handle sidechain rows gracefully', () => {
      const scanner = universalArtifactScanner();
      
      const sidechainRow = {
        ...createToolUseRow('artifacts_create', { name: 'Test' }, 'tu_1'),
        isSidechain: true,
      };
      
      scanner.feed(sidechainRow);
      
      const artifacts = scanner.list();
      
      expect(artifacts.length).toBe(0);
    });

    it('should return empty array for empty scanner', () => {
      const scanner = universalArtifactScanner();
      
      const artifacts = scanner.list();
      
      expect(artifacts).toEqual([]);
    });

    it('should handle tool_use without matching tool_result', () => {
      const scanner = universalArtifactScanner();
      
      const toolUseRow = createToolUseRow('artifacts_create', {
        name: 'Orphan',
        type: 'html',
      }, 'tu_orphan');
      
      scanner.feed(toolUseRow);
      
      const artifacts = scanner.list();
      
      // Should not include orphaned tool uses
      expect(artifacts.length).toBe(0);
    });
  });

  describe('getArtifactPart', () => {
    it('should return artifact info for artifacts_create', () => {
      const input = { name: 'Test', type: 'html', content: '<h1>Test</h1>' };
      const result = { slug: 'test-123' };
      
      const part = getArtifactPart('artifacts_create', input, result, '/tmp');
      
      expect(part).toEqual({
        artifact: {
          slug: 'test-123',
          type: 'html',
          name: 'Test',
          toolName: 'artifacts_create',
        },
      });
    });

    it('should return null for non-artifacts tools', () => {
      const input = { file_path: '/tmp/test.txt' };
      const result = { success: true };
      
      const part = getArtifactPart('Write', input, result, '/tmp');
      
      expect(part).toBeNull();
    });
  });

  describe('transcriptUniversalArtifacts (incremental transcript scan)', () => {
    const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'universal-artifacts-'));
    afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

    const writeTranscript = (rows) => {
      const file = path.join(TMP, `t-${Math.random().toString(36).slice(2)}.jsonl`);
      fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
      return file;
    };

    it('reads artifacts_create + artifacts_update from a transcript, oldest first, with the hooked proxy URL', () => {
      const file = writeTranscript([
        createToolUseRow('artifacts_create', { name: 'Demo', type: 'html', content: '<p>v1</p>' }, 'tu_1', '2024-01-01T00:00:00.000Z'),
        createToolResultRow('tu_1', { slug: 'demo', url: 'http://127.0.0.1:4790/artifact/demo' }, '2024-01-01T00:00:01.000Z'),
        createToolUseRow('artifacts_update', { slug: 'demo', content: '<p>v2</p>' }, 'tu_2', '2024-01-01T00:00:02.000Z'),
        createToolResultRow('tu_2', { slug: 'demo', version: 1 }, '2024-01-01T00:00:03.000Z'),
      ]);

      const list = transcriptUniversalArtifacts(file);
      // the update carries no name/type: the create's values are kept, the timestamp follows the update.
      // The URL of the result is not used: the view URL is always hooked's content route.
      expect(list).toEqual([
        { slug: 'demo', type: 'html', name: 'Demo', at: '2024-01-01T00:00:03.000Z', url: PROXY('demo') },
      ]);
    });

    it('reads a transcript written by Claude Code, whose relative result URL is not opened', () => {
      const file = writeTranscript([
        createToolUseRow('mcp__artifacts__artifacts_create', { name: 'CC', type: 'markdown', content: '# hi' }, 'tu_1'),
        claudeCodeMcpResultRow('tu_1', { slug: 'cc', url: '/app/artifacts/cc' }),
      ]);
      expect(transcriptUniversalArtifacts(file)).toEqual([
        { slug: 'cc', type: 'markdown', name: 'CC', at: expect.any(String), url: PROXY('cc') },
      ]);
    });

    it('falls back to hooked’s content route when the result carries no URL', () => {
      const file = writeTranscript([
        createToolUseRow('artifacts_create', { name: 'No URL', type: 'markdown', content: '# hi' }, 'tu_1'),
        createToolResultRow('tu_1', { slug: 'no-url' }),
      ]);
      const list = transcriptUniversalArtifacts(file);
      expect(list[0]).toMatchObject({ slug: 'no-url', type: 'markdown', name: 'No URL', url: PROXY('no-url') });
    });

    it('honours opts.hookedPort in the view URL', () => {
      const file = writeTranscript([
        createToolUseRow('artifacts_create', { name: 'P', type: 'html', content: '<p/>' }, 'tu_1'),
        createToolResultRow('tu_1', { slug: 'ported' }),
      ]);
      expect(transcriptUniversalArtifacts(file, { hookedPort: 5555 })[0].url).toBe(PROXY('ported', 5555));
    });

    it('reads only the appended lines on the next call and survives a missing file', () => {
      const file = writeTranscript([
        createToolUseRow('artifacts_create', { name: 'A', type: 'svg', content: '<svg/>' }, 'tu_a'),
        createToolResultRow('tu_a', { slug: 'a' }),
      ]);
      expect(transcriptUniversalArtifacts(file).map((a) => a.slug)).toEqual(['a']);
      // Append a second artifact: only the new lines are parsed.
      fs.appendFileSync(file, [
        JSON.stringify(createToolUseRow('artifacts_create', { name: 'B', type: 'image', content: '…' }, 'tu_b')),
        JSON.stringify(createToolResultRow('tu_b', { slug: 'b' })),
      ].join('\n') + '\n');
      expect(transcriptUniversalArtifacts(file).map((a) => a.slug)).toEqual(['a', 'b']);
      expect(transcriptUniversalArtifacts(path.join(TMP, 'gone.jsonl'))).toEqual([]);
    });
  });

  describe('api.js route (GET /api/universal-artifacts?id=)', () => {
    const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'universal-artifacts-api-'));
    afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

    const ctxWith = (session) => ({
      findSessionAny: (id) => (session && id === session.id ? session : null),
      fail: (status, error) => ({ status, body: { ok: false, error } }),
      json: (body) => ({ status: 200, body }),
    });

    // ctxWith has no settings: these artifacts are all named, so the artifacts server is never asked.
    it('answers the session’s artifacts as JSON', async () => {
      const file = path.join(TMP, 's.jsonl');
      fs.writeFileSync(file, [
        JSON.stringify(createToolUseRow('artifacts_create', { name: 'R', type: 'html', content: '<p/>' }, 'tu_1')),
        JSON.stringify(createToolResultRow('tu_1', { slug: 'r', url: 'http://127.0.0.1:4790/artifact/r' })),
      ].join('\n') + '\n');
      const routes = apiFactory(ctxWith({ id: 'sess1', file }));
      const res = await routes[''].GET(new Request('http://hooked.local/api/universal-artifacts?id=sess1'));
      expect(res.status).toBe(200);
      expect(res.body.artifacts).toEqual([
        { slug: 'r', type: 'html', name: 'R', at: expect.any(String), url: PROXY('r') },
      ]);
    });

    it('400 without id, 404 for an unknown session', async () => {
      const routes = apiFactory(ctxWith(null));
      expect((await routes[''].GET(new Request('http://hooked.local/api/universal-artifacts'))).status).toBe(400);
      expect((await routes[''].GET(new Request('http://hooked.local/api/universal-artifacts?id=nope'))).status).toBe(404);
    });
  });

  describe('api.js routes that call the artifacts server', () => {
    const TOKEN = 'art_test-token';
    // Stands in for the artifacts server's REST API. Like the real one, it answers 404 to an
    // unknown slug and to a missing or wrong token alike.
    const STORE = {
      demo: { name: 'Démo', type: 'html', contentType: 'text/html', body: '<h1>Démo</h1>' },
      doc: { name: 'Doc', type: 'markdown', contentType: 'text/markdown', body: '# Title\n\nHello **world**' },
    };
    const requests = [];
    let server;
    let serverUrl;
    beforeAll(async () => {
      server = http.createServer((req, res) => {
        requests.push({ url: req.url, authorization: req.headers.authorization });
        if (req.url === '/api/artifacts' && req.headers.authorization === `Bearer ${TOKEN}`) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(Object.entries(STORE).map(([slug, { name, type }]) => ({ slug, name, type }))));
          return;
        }
        const slug = req.url.match(/^\/api\/artifacts\/([^/]+)\/raw$/)?.[1];
        const artifact = slug && STORE[decodeURIComponent(slug)];
        if (!artifact || req.headers.authorization !== `Bearer ${TOKEN}`) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        res.writeHead(200, { 'Content-Type': artifact.contentType });
        res.end(artifact.body);
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      serverUrl = `http://127.0.0.1:${server.address().port}`;
    });
    afterAll(() => new Promise((resolve) => server.close(resolve)));

    const routesWith = (settings, session = null) => apiFactory({
      port: 4123,
      settings: () => settings,
      findSessionAny: (id) => (session && id === session.id ? session : null),
      json: (body) => ({ status: 200, body }),
      fail: (status, error) => new Response(JSON.stringify({ ok: false, error }), { status, headers: { 'content-type': 'application/json' } }),
    });
    const configured = (overrides = {}, session = null) =>
      routesWith({ 'universalArtifacts.url': serverUrl, 'universalArtifacts.token': TOKEN, ...overrides }, session);
    const get = (routes, query) => routes.content.GET(new Request(`http://hooked.local/api/universal-artifacts/content${query}`));

    it('fetches the artifact with the Bearer token and serves it sandboxed, as UTF-8', async () => {
      const res = await get(configured(), '?slug=demo');
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(res.headers.get('content-security-policy')).toMatch(/^sandbox /);
      expect(await res.text()).toBe('<h1>Démo</h1>');
      expect(requests.at(-1)).toEqual({ url: '/api/artifacts/demo/raw', authorization: `Bearer ${TOKEN}` });
    });

    it('accepts a server URL with a trailing slash', async () => {
      expect((await get(configured({ 'universalArtifacts.url': `${serverUrl}/` }), '?slug=demo')).status).toBe(200);
      expect(requests.at(-1).url).toBe('/api/artifacts/demo/raw');
    });

    it('renders markdown artifacts as an HTML page', async () => {
      const res = await get(configured(), '?slug=doc');
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      const body = await res.text();
      expect(body).toContain('<h1>Title</h1>');
      expect(body).toContain('<strong>world</strong>');
    });

    it('404 for an unknown slug or a refused token', async () => {
      expect((await get(configured(), '?slug=nope')).status).toBe(404);
      expect((await get(configured({ 'universalArtifacts.token': 'art_wrong' }), '?slug=demo')).status).toBe(404);
    });

    it('400 without slug, 404 for a hostile slug, which never reaches the server', async () => {
      const before = requests.length;
      expect((await get(configured(), '')).status).toBe(400);
      expect((await get(configured(), '?slug=..%2F..%2Fetc')).status).toBe(404);
      expect(requests.length).toBe(before);
    });

    it('503 while no token is set', async () => {
      const before = requests.length;
      expect((await get(configured({ 'universalArtifacts.token': '' }), '?slug=demo')).status).toBe(503);
      expect(requests.length).toBe(before);
    });

    it('502 when the server cannot be reached', async () => {
      const closed = http.createServer();
      await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
      const { port } = closed.address();
      await new Promise((resolve) => closed.close(resolve));
      expect((await get(configured({ 'universalArtifacts.url': `http://127.0.0.1:${port}` }), '?slug=demo')).status).toBe(502);
    });

    describe('session list of an artifact the session only opened', () => {
      const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'universal-artifacts-opened-'));
      afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

      // A file of its own each time: the incremental scan keeps what it read of a path.
      let transcripts = 0;
      const sessionThatOpened = (slug) => {
        const file = path.join(TMP, `${slug}-${++transcripts}.jsonl`);
        fs.writeFileSync(file, [
          JSON.stringify(createToolUseRow('mcp__artifacts__artifacts_open', { slug }, 'tu_o')),
          JSON.stringify(claudeCodeMcpResultRow('tu_o', { url: `/app/artifacts/${slug}` })),
        ].join('\n') + '\n');
        return { id: `sess-${slug}`, file };
      };
      const list = async (routes, session) =>
        (await routes[''].GET(new Request(`http://hooked.local/api/universal-artifacts?id=${session.id}`))).body.artifacts;
      const listRequests = () => requests.filter((r) => r.url === '/api/artifacts');

      it('takes its name and type from the server, asked once with the Bearer token', async () => {
        const session = sessionThatOpened('demo');
        const routes = configured({}, session);
        const before = listRequests().length;

        expect(await list(routes, session)).toEqual([
          { slug: 'demo', type: 'html', name: 'Démo', at: expect.any(String), url: PROXY('demo') },
        ]);
        expect(await list(routes, session)).toMatchObject([{ name: 'Démo', type: 'html' }]);
        expect(listRequests().slice(before)).toEqual([{ url: '/api/artifacts', authorization: `Bearer ${TOKEN}` }]);
      });

      it('keeps its slug as the name while the server cannot tell', async () => {
        const unlisted = sessionThatOpened('unlisted');
        expect(await list(configured({}, unlisted), unlisted)).toMatchObject([{ slug: 'unlisted', name: 'unlisted', type: 'unknown' }]);

        const demo = sessionThatOpened('demo');
        expect(await list(configured({ 'universalArtifacts.token': 'art_wrong' }, demo), demo)).toMatchObject([{ name: 'demo', type: 'unknown' }]);
        expect(await list(configured({ 'universalArtifacts.url': 'http://127.0.0.1:1' }, demo), demo)).toMatchObject([{ name: 'demo', type: 'unknown' }]);
      });

      it('does not ask the server while no token is set', async () => {
        const session = sessionThatOpened('demo');
        const before = listRequests().length;
        expect(await list(configured({ 'universalArtifacts.token': '' }, session), session)).toMatchObject([{ name: 'demo', type: 'unknown' }]);
        expect(listRequests().length).toBe(before);
      });
    });
  });

  describe('artifactViewUrl', () => {
    it('is hooked’s content route, on the port hooked listens on', () => {
      expect(artifactViewUrl('demo')).toBe(PROXY('demo'));
      expect(artifactViewUrl('demo', 8080)).toBe(PROXY('demo', 8080));
      expect(artifactViewUrl('a b&c')).toBe(PROXY('a b&c'));
    });
  });
});
