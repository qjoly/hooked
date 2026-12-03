import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { artifactsInTranscript } from '../lib/artifacts.js';
import { transcriptArtifacts } from '../server/transcript.js';

const at = (n) => `2026-12-02T10:0${n}:00.000Z`;
const assistant = (n, content, extra = {}) => ({ type: 'assistant', timestamp: at(n), message: { role: 'assistant', content }, ...extra });
const toolResult = (n, id, toolUseResult, text = 'ok') => ({
  type: 'user',
  timestamp: at(n),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] },
  toolUseResult,
});
const artifactCall = (n, id, input) => assistant(n, [{ type: 'tool_use', id, name: 'Artifact', input }]);

describe('artifacts of a transcript', () => {
  it('keeps what the Artifact tool wrote and the links of Claude’s replies, in order of appearance', () => {
    const rows = [
      artifactCall(1, 't1', { file_path: '/tmp/deck/index.html', root: '/tmp/deck' }),
      toolResult(2, 't1', {
        url: 'https://claude.ai/artifact/AAAAAAAA1',
        title: 'Deck Q4',
        type: { url: 'https://claude.ai/artifact/TYPETYPE9' },
      }),
      assistant(3, [{
        type: 'text',
        text: 'Voici [la maquette](https://claude.ai/artifact/BBBBBBBB2) et le deck https://claude.ai/artifact/AAAAAAAA1.',
      }]),
      artifactCall(4, 't3', { action: 'upload_asset', url: 'https://claude.ai/artifact/CCCCCCCC5', file_path: '/tmp/a.png' }),
      toolResult(5, 't3', { written: { url: 'https://claude.ai/artifact/CCCCCCCC5' }, asset_upload: { id: 'x' } }),
      assistant(6, [{
        type: 'text',
        text: 'Design : https://claude.ai/design/p/DDDDDDDD6 — page : https://claude.ai/code/artifact/0b5c8e2a-1f3d-4c2e-9a77-5d1e2f3a4b5c)',
      }]),
    ];
    expect(artifactsInTranscript(rows)).toEqual([
      { url: 'https://claude.ai/artifact/AAAAAAAA1', title: 'Deck Q4', at: at(2) },
      { url: 'https://claude.ai/artifact/BBBBBBBB2', title: 'la maquette', at: at(3) },
      { url: 'https://claude.ai/artifact/CCCCCCCC5', title: null, at: at(5) },
      { url: 'https://claude.ai/design/p/DDDDDDDD6', title: null, at: at(6) },
      { url: 'https://claude.ai/code/artifact/0b5c8e2a-1f3d-4c2e-9a77-5d1e2f3a4b5c', title: null, at: at(6) },
    ]);
  });

  it('leaves out what the session only read and the links the user pasted', () => {
    const rows = [
      { type: 'user', timestamp: at(1), message: { role: 'user', content: 'Relis https://claude.ai/artifact/USERUSER3' } },
      artifactCall(2, 't2', { action: 'read', url: 'https://claude.ai/artifact/READREAD4' }),
      toolResult(3, 't2', { artifactRead: true, read: {} }, '[Created from the Artifact type https://claude.ai/artifact/TYPETYPE9]'),
      // A Bash output is not an artifact handed to the user, whatever it prints.
      assistant(4, [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'cat notes.md' } }]),
      toolResult(5, 'b1', { url: 'https://claude.ai/artifact/BASHBASH7' }, 'https://claude.ai/artifact/BASHBASH7'),
      assistant(6, [{ type: 'text', text: 'Sous-agent : https://claude.ai/artifact/SIDESIDE8' }], { isSidechain: true }),
    ];
    expect(artifactsInTranscript(rows)).toEqual([]);
  });

  it('names an artifact after the Artifact tool’s title over a link label', () => {
    const rows = [
      assistant(1, [{ type: 'text', text: 'Brouillon : [v1](https://claude.ai/artifact/AAAAAAAA1)' }]),
      artifactCall(2, 't1', { file_path: '/tmp/deck/index.html' }),
      toolResult(3, 't1', { url: 'https://claude.ai/artifact/AAAAAAAA1', title: 'Deck Q4' }),
      assistant(4, [{ type: 'text', text: 'Mis à jour : [le deck](https://claude.ai/artifact/AAAAAAAA1)' }]),
    ];
    expect(artifactsInTranscript(rows)).toEqual([
      { url: 'https://claude.ai/artifact/AAAAAAAA1', title: 'Deck Q4', at: at(1) },
    ]);
  });
});

describe('reading a transcript as it grows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-artifacts-'));
  const file = path.join(dir, 'session.jsonl');
  const line = (row) => JSON.stringify(row) + '\n';
  const text = (n, url) => assistant(n, [{ type: 'text', text: `Voilà : ${url}` }]);
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reads only complete lines, then picks up what was appended', () => {
    const second = line(text(2, 'https://claude.ai/artifact/BBBBBBBB2'));
    fs.writeFileSync(file, line(text(1, 'https://claude.ai/artifact/AAAAAAAA1')) + second.slice(0, 20));
    expect(transcriptArtifacts(file).map((a) => a.url)).toEqual(['https://claude.ai/artifact/AAAAAAAA1']);
    fs.appendFileSync(file, second.slice(20));
    expect(transcriptArtifacts(file).map((a) => a.url)).toEqual([
      'https://claude.ai/artifact/AAAAAAAA1',
      'https://claude.ai/artifact/BBBBBBBB2',
    ]);
  });

  it('starts over when the file was rewritten shorter', () => {
    fs.writeFileSync(file, line(text(3, 'https://claude.ai/artifact/CCCCCCCC5')));
    expect(transcriptArtifacts(file).map((a) => a.url)).toEqual(['https://claude.ai/artifact/CCCCCCCC5']);
  });

  it('has nothing for a missing file', () => {
    expect(transcriptArtifacts(path.join(dir, 'gone.jsonl'))).toEqual([]);
  });
});
