/**
 * Tests for Universal Artifacts extension.
 * Characterization tests for tool call detection and artifact extraction.
 */

import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { universalArtifactScanner, getArtifactInfoFromToolUse, isArtifactsTool } from '../lib/artifacts.js';
import { getArtifactPart } from '../server/index.js';
import { transcriptUniversalArtifacts } from '../server/transcript.js';
import apiFactory from '../api.js';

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

    it('reads artifacts_create + artifacts_update from a transcript, oldest first, with the app URL', () => {
      const file = writeTranscript([
        createToolUseRow('artifacts_create', { name: 'Demo', type: 'html', content: '<p>v1</p>' }, 'tu_1', '2024-01-01T00:00:00.000Z'),
        createToolResultRow('tu_1', { slug: 'demo', url: 'http://127.0.0.1:4790/artifact/demo' }, '2024-01-01T00:00:01.000Z'),
        createToolUseRow('artifacts_update', { slug: 'demo', content: '<p>v2</p>' }, 'tu_2', '2024-01-01T00:00:02.000Z'),
        createToolResultRow('tu_2', { slug: 'demo', version: 1 }, '2024-01-01T00:00:03.000Z'),
      ]);

      const list = transcriptUniversalArtifacts(file);
      // the update carries no name/type: the create's values are kept, the timestamp follows the update
      expect(list).toEqual([
        { slug: 'demo', type: 'html', name: 'Demo', at: '2024-01-01T00:00:03.000Z', url: 'http://127.0.0.1:4790/artifact/demo' },
      ]);
    });

    it('falls back to the default artifacts-app URL when the result carries none', () => {
      const file = writeTranscript([
        createToolUseRow('artifacts_create', { name: 'No URL', type: 'markdown', content: '# hi' }, 'tu_1'),
        createToolResultRow('tu_1', { slug: 'no-url' }),
      ]);
      const list = transcriptUniversalArtifacts(file);
      expect(list[0]).toMatchObject({ slug: 'no-url', type: 'markdown', name: 'No URL', url: 'http://127.0.0.1:4790/artifact/no-url' });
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
        { slug: 'r', type: 'html', name: 'R', at: expect.any(String), url: 'http://127.0.0.1:4790/artifact/r' },
      ]);
    });

    it('400 without id, 404 for an unknown session', () => {
      const routes = apiFactory(ctxWith(null));
      expect(routes[''].GET(new Request('http://hooked.local/api/universal-artifacts')).status).toBe(400);
      expect(routes[''].GET(new Request('http://hooked.local/api/universal-artifacts?id=nope')).status).toBe(404);
    });
  });
});
