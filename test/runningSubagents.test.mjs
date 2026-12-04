/*
 * Sous-agents qu'aucun tool_use ne déclare encore (server/subagents.js).
 *
 * Un skill lancé en commande slash délègue à un sous-agent foreground, et le CLI n'écrit le tour
 * parent — donc le `tool_use` que buildSubagents apparie — qu'une fois ce sous-agent terminé.
 * Pendant les minutes que dure une revue, la seule trace est le fichier du sous-agent lui-même.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSubagents, subagentStatus } from '../server/index.js';

let dir, transcript;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-subagents-'));
  transcript = path.join(dir, 'sess.jsonl');
  fs.writeFileSync(transcript, '');
  const sub = path.join(dir, 'sess', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'agent-abc123.meta.json'), JSON.stringify({ agentType: 'general-purpose' }));
  fs.writeFileSync(path.join(sub, 'agent-abc123.jsonl'), [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'Review target: PR #1\nBe thorough.' }, timestamp: '2026-09-17T12:28:50.000Z' }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'reading' }] } }),
  ].join('\n') + '\n');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('buildSubagents — agent en cours, non déclaré par le parent', () => {
  it('le découvre depuis son propre fichier', () => {
    const [a, ...rest] = buildSubagents(transcript);
    expect(rest).toEqual([]);
    expect(a.agentId).toBe('abc123');
    expect(a.type).toBe('general-purpose');
    expect(a.running).toBe(true);
    expect(a.result).toBeNull();
    expect(a.description).toBe('Review target: PR #1');
    expect(a.ts).toBe('2026-09-17T12:28:50.000Z');
  });

  it('ne double pas un agent que le parent a déjà journalisé', () => {
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Task', input: { description: 'review', prompt: 'p' } }] } }),
      JSON.stringify({ type: 'user', toolUseResult: { agentId: 'abc123' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'done' }] } }),
    ].join('\n') + '\n');
    const out = buildSubagents(transcript);
    expect(out).toHaveLength(1);
    expect(out[0].running).toBeUndefined();
  });

  it('sans dossier de sous-agents, rien à découvrir', () => {
    fs.rmSync(path.join(dir, 'sess'), { recursive: true, force: true });
    expect(buildSubagents(transcript)).toEqual([]);
  });
});

const line = (o) => JSON.stringify(o);
const toolUse = (id, input) => line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input }] } });

describe('buildSubagents — suivi en direct', () => {
  it('relie un appel en cours à son fichier par le toolUseId du meta, sans doublon', () => {
    const sub = path.join(dir, 'sess', 'subagents');
    fs.writeFileSync(path.join(sub, 'agent-abc123.meta.json'), JSON.stringify({ agentType: 'Explore', toolUseId: 't1', requestShape: 'foreground' }));
    fs.appendFileSync(path.join(sub, 'agent-abc123.jsonl'), line({ type: 'assistant', timestamp: '2026-09-17T12:29:00.000Z', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: { command: 'npm   test' } }] } }) + '\n');
    fs.writeFileSync(transcript, toolUse('t1', { description: 'review', prompt: 'p', subagent_type: 'Explore' }) + '\n');
    const out = buildSubagents(transcript);
    expect(out).toHaveLength(1);
    const [a] = out;
    expect(a.agentId).toBe('abc123');
    expect(a.state).toBeNull();
    expect(a.progress.toolUses).toBe(1);
    expect(a.progress.lastTool).toMatchObject({ name: 'Bash', detail: 'npm test' });
    expect(a.model).toBe('claude-opus-5-5');
    expect(subagentStatus(a, true)).toBe('running');
    expect(subagentStatus(a, false)).toBe('stopped');
  });

  it('un meta finished clôt un agent même sans tool_result', () => {
    const sub = path.join(dir, 'sess', 'subagents');
    fs.writeFileSync(path.join(sub, 'agent-abc123.meta.json'), JSON.stringify({ agentType: 'x', finished: true }));
    const [a] = buildSubagents(transcript);
    expect(a.running).toBe(false);
    expect(subagentStatus(a, true)).toBe('done');
    expect(a.result).toBe('reading');
  });

  it("agent de fond : l'accusé n'est pas un résultat, la notification et le SubagentHandback le sont", () => {
    const sub = path.join(dir, 'sess', 'subagents');
    fs.writeFileSync(path.join(sub, 'agent-abc123.meta.json'), JSON.stringify({ toolUseId: 't1', requestShape: 'background' }));
    const ack = line({ type: 'user', toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'abc123', resolvedModel: 'claude-opus-5-5' },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'Async agent launched successfully.\nagentId: abc123 (internal ID)' }] }] } });
    fs.writeFileSync(transcript, [toolUse('t1', { description: 'bg', prompt: 'p', run_in_background: true }), ack].join('\n') + '\n');
    let [a] = buildSubagents(transcript);
    expect(a.background).toBe(true);
    expect(a.result).toBeNull();
    expect(subagentStatus(a, true)).toBe('running');

    fs.appendFileSync(path.join(sub, 'agent-abc123.jsonl'), line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'h', name: 'SubagentHandback', input: { message: '## Report' } }] } }) + '\n');
    const note = '<task-notification>\n<task-id>abc123</task-id>\n<tool-use-id>t1</tool-use-id>\n<status>completed</status>\n'
      + '<result>This agent\'s report was delivered to you as a message from "abc123".</result>\n'
      + '<usage><subagent_tokens>1200</subagent_tokens><tool_uses>7</tool_uses><duration_ms>9000</duration_ms></usage>\n</task-notification>';
    fs.appendFileSync(transcript, line({ type: 'queue-operation', operation: 'enqueue', content: note }) + '\n');
    [a] = buildSubagents(transcript);
    expect(subagentStatus(a, false)).toBe('done');
    expect(a.result).toBe('## Report');
    expect(a).toMatchObject({ totalTokens: 1200, toolUses: 7, durationMs: 9000 });
  });
});
