/**
 * Tests for Universal Artifacts extension.
 * Characterization tests for tool call detection and artifact extraction.
 */

import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { universalArtifactScanner, getArtifactInfoFromToolUse, isArtifactsTool, artifactViewUrl, DEFAULT_HOOKED_PORT } from '../lib/artifacts.js';
import { getArtifactPart } from '../server/index.js';
import { transcriptUniversalArtifacts } from '../server/transcript.js';
import { artifactsHome, readArtifactRaw, contentTypeFor } from '../server/store.js';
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

describe('Universal Artifacts Extension', () => {
  describe('isArtifactsTool', () => {
    it('should identify artifacts_create as artifacts tool', () => {
      expect(isArtifactsTool('artifacts_create')).toBe(true);
    });

    it('should identify artifacts_update as artifacts tool', () => {
      expect(isArtifactsTool('artifacts_update')).toBe(true);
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
      expect(artifacts[0].url).toBe('http://127.0.0.1:4790/artifact/from-pi');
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
      expect(artifacts[0].url).toBe('http://127.0.0.1:4790/artifact/pi-slug');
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
      // The loopback URL of the dead artifacts web app is rewritten to hooked's content route.
      expect(list).toEqual([
        { slug: 'demo', type: 'html', name: 'Demo', at: '2024-01-01T00:00:03.000Z', url: PROXY('demo') },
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

    it('answers the session’s artifacts as JSON', () => {
      const file = path.join(TMP, 's.jsonl');
      fs.writeFileSync(file, [
        JSON.stringify(createToolUseRow('artifacts_create', { name: 'R', type: 'html', content: '<p/>' }, 'tu_1')),
        JSON.stringify(createToolResultRow('tu_1', { slug: 'r', url: 'http://127.0.0.1:4790/artifact/r' })),
      ].join('\n') + '\n');
      const routes = apiFactory(ctxWith({ id: 'sess1', file }));
      const res = routes[''].GET(new Request('http://hooked.local/api/universal-artifacts?id=sess1'));
      expect(res.status).toBe(200);
      expect(res.body.artifacts).toEqual([
        { slug: 'r', type: 'html', name: 'R', at: expect.any(String), url: PROXY('r') },
      ]);
    });

    it('400 without id, 404 for an unknown session', () => {
      const routes = apiFactory(ctxWith(null));
      expect(routes[''].GET(new Request('http://hooked.local/api/universal-artifacts')).status).toBe(400);
      expect(routes[''].GET(new Request('http://hooked.local/api/universal-artifacts?id=nope')).status).toBe(404);
    });
  });

  describe('api.js route (GET /api/universal-artifacts/content?slug=)', () => {
    const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'universal-artifacts-store-'));
    const OLD_ENV = process.env.ARTIFACTS_HOME;
    afterAll(() => {
      if (OLD_ENV === undefined) delete process.env.ARTIFACTS_HOME;
      else process.env.ARTIFACTS_HOME = OLD_ENV;
      fs.rmSync(TMP, { recursive: true, force: true });
    });

    const ctx = {
      home: os.homedir(),
      port: 4123,
      fail: (status, error) => new Response(JSON.stringify({ ok: false, error }), { status, headers: { 'content-type': 'application/json' } }),
      json: (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }),
    };

    it('serves the raw artifact from the local store with the right content type', async () => {
      process.env.ARTIFACTS_HOME = TMP;
      fs.writeFileSync(path.join(TMP, 'index.json'), JSON.stringify({ demo: { name: 'Demo', type: 'html', ext: '.html' } }));
      fs.writeFileSync(path.join(TMP, 'demo.html'), '<h1>Demo</h1>');
      const routes = apiFactory(ctx);
      const res = routes.content.GET(new Request('http://hooked.local/api/universal-artifacts/content?slug=demo'));
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(await res.text()).toBe('<h1>Demo</h1>');
    });

    it('renders markdown artifacts as an HTML page', async () => {
      process.env.ARTIFACTS_HOME = TMP;
      fs.writeFileSync(path.join(TMP, 'index.json'), JSON.stringify({ doc: { name: 'Doc', type: 'markdown', ext: '.md' } }));
      fs.writeFileSync(path.join(TMP, 'doc.md'), '# Title\n\nHello **world**');
      const routes = apiFactory(ctx);
      const res = routes.content.GET(new Request('http://hooked.local/api/universal-artifacts/content?slug=doc'));
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      const body = await res.text();
      expect(body).toContain('<h1>Title</h1>');
      expect(body).toContain('<strong>world</strong>');
    });

    it('400 without slug, 404 for an unknown or hostile slug', async () => {
      process.env.ARTIFACTS_HOME = TMP;
      const routes = apiFactory(ctx);
      expect(routes.content.GET(new Request('http://hooked.local/api/universal-artifacts/content')).status).toBe(400);
      expect(routes.content.GET(new Request('http://hooked.local/api/universal-artifacts/content?slug=nope')).status).toBe(404);
      expect(routes.content.GET(new Request('http://hooked.local/api/universal-artifacts/content?slug=..%2F..%2Fetc')).status).toBe(404);
    });
  });

  describe('artifactViewUrl', () => {
    it('rewrites any loopback URL to hooked’s content route (the artifacts web app is gone, its API needs a token)', () => {
      expect(artifactViewUrl('demo', 'http://127.0.0.1:4790/artifact/demo')).toBe(PROXY('demo'));
      expect(artifactViewUrl('demo', 'http://127.0.0.1:4789/app/artifacts/demo')).toBe(PROXY('demo'));
      expect(artifactViewUrl('demo', 'http://localhost:4790/artifact/demo')).toBe(PROXY('demo'));
      expect(artifactViewUrl('demo', undefined, 4123)).toBe(PROXY('demo'));
      expect(artifactViewUrl('demo', null, 8080)).toBe(PROXY('demo', 8080));
    });

    it('keeps external URLs as they are', () => {
      expect(artifactViewUrl('demo', 'https://example.com/artifact/demo')).toBe('https://example.com/artifact/demo');
    });
  });

  describe('store (local ~/.artifacts read)', () => {
    const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'universal-artifacts-disk-'));
    afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

    it('reads an artifact and refuses traversal', () => {
      fs.writeFileSync(path.join(TMP, 'index.json'), JSON.stringify({ a: { type: 'svg', ext: '.svg' } }));
      fs.writeFileSync(path.join(TMP, 'a.svg'), '<svg/>');
      const raw = readArtifactRaw(TMP, 'a');
      expect(raw.type).toBe('svg');
      expect(raw.content.toString()).toBe('<svg/>');
      expect(contentTypeFor(raw.type, raw.ext)).toBe('image/svg+xml');
      expect(readArtifactRaw(TMP, '../index')).toBeNull();
      expect(readArtifactRaw(TMP, 'missing')).toBeNull();
      expect(readArtifactRaw(TMP, '')).toBeNull();
    });

    it('artifactsHome prefers $ARTIFACTS_HOME', () => {
      const old = process.env.ARTIFACTS_HOME;
      process.env.ARTIFACTS_HOME = '/tmp/custom-artifacts';
      expect(artifactsHome({ home: '/home/x' })).toBe('/tmp/custom-artifacts');
      if (old === undefined) delete process.env.ARTIFACTS_HOME;
      else process.env.ARTIFACTS_HOME = old;
      expect(artifactsHome({ home: '/home/x' })).toBe(path.join('/home/x', '.artifacts'));
    });
  });
});
