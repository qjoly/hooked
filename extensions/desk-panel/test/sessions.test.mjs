import { describe, it, expect } from 'vitest';
import { panelSocketUrl, panelItems, panelState, newlyWaiting } from '../lib/sessions.js';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const ago = (h) => new Date(NOW - h * 3600_000).toISOString();

describe('panelSocketUrl', () => {
  it('reads an address with or without port and scheme', () => {
    expect(panelSocketUrl('192.168.0.238')).toBe('ws://192.168.0.238:4124/v1/ws');
    expect(panelSocketUrl(' tablet.lan:9000 ')).toBe('ws://tablet.lan:9000/v1/ws');
    expect(panelSocketUrl('http://tablet')).toBe('ws://tablet:4124/v1/ws');
    expect(panelSocketUrl('https://tablet')).toBe('wss://tablet:4124/v1/ws');
  });

  it('refuses what is not an address', () => {
    expect(panelSocketUrl('')).toBeNull();
    expect(panelSocketUrl('ftp://tablet')).toBeNull();
    expect(panelSocketUrl('a b')).toBeNull();
  });
});

describe('panelItems', () => {
  const sessions = [
    { id: 'w', title: 'Working', projectName: 'hooked', state: 'working', activity: 'Bash', lastActivity: ago(0) },
    { id: 'q', title: 'Asks', projectName: 'infra', state: 'working', hasQuestion: true, lastActivity: ago(1) },
    { id: 'old', title: 'Stale', state: 'waiting', lastActivity: ago(30) },
    { id: 'wait', title: 'Done its turn', state: 'waiting', lastActivity: ago(2) },
    { id: 'end', title: 'Ended', state: 'ended', lastActivity: ago(0) },
    { id: 'arch', title: 'Archived', state: 'working', lastActivity: ago(0) },
    { id: 'bg', lastPrompt: 'watch the deploy', state: 'background', lastActivity: ago(50) },
    { id: 'pr', title: 'Opened a PR', state: 'past', hasPr: true, lastActivity: ago(20) },
    { id: 'gone', title: 'Yesterday', state: 'past', lastActivity: ago(25) },
  ];

  it('keeps live sessions, those waiting for you first', () => {
    const items = panelItems(sessions, { arch: { archived: true } }, NOW);
    expect(items.map((i) => i.id)).toEqual(['q', 'wait', 'w', 'bg', 'end', 'pr']);
    expect(items[0]).toEqual({ id: 'q', title: 'Asks', project: 'infra', status: 'attention', activity: null, needsYou: true, more: expect.any(Object) });
    expect(items[2]).toMatchObject({ status: 'working', activity: 'Bash', needsYou: false });
    expect(items[3].title).toBe('watch the deploy');
  });

  it('keeps sessions finished in the last day, last and never waiting for you', () => {
    const items = panelItems(sessions, {}, NOW).filter((i) => i.status === 'ended');
    expect(items.map((i) => [i.id, i.needsYou])).toEqual([['end', false], ['pr', false]]);
  });

  it('counts what waits for you', () => {
    expect(panelState(panelItems(sessions, {}, NOW))).toMatchObject({ value: 2, label: 'Waiting for you' });
  });
});

describe('more', () => {
  const live = {
    id: 'm', title: 'Refactor billing', projectName: 'api', gitBranch: 'refactor/billing', state: 'working', lastActivity: ago(0),
    model: 'claude-opus-5-5', effort: 'high', cost: 4.123, lastUsage: { contextTokens: 86_400 }, startTs: ago(2), userPrompts: 6,
    todo: { total: 5, done: 3, current: 'Moving invoice totals' },
    lastPrompt: 'Split the billing service', lastReply: 'x'.repeat(240),
    bgJobs: [{ kind: 'bash', label: 'pg_upgrade', startedAt: ago(0.2), status: 'running' }],
  };
  const more = (s) => panelItems([s], {}, NOW)[0].more;

  it('tells where a session stands and what it costs', () => {
    expect(more(live)).toEqual({
      subtitle: 'api · refactor/billing',
      progress: { done: 3, total: 5, label: 'Moving invoice totals' },
      blocks: [
        { label: 'Background', items: [{ title: 'pg_upgrade', subtitle: 'bash · started 12 min ago', status: 'running' }] },
        { label: 'You asked', text: 'Split the billing service' },
        { label: 'Last reply', text: `${'x'.repeat(240)}…` },
      ],
      facts: [
        { label: 'Model', value: 'Opus 5.5 · high' },
        { label: 'Cost', value: '$4.12' },
        { label: 'Context', value: '86k tokens' },
        { label: 'Started', value: '2 h ago' },
        { label: 'Prompts', value: '6' },
      ],
    });
  });

  it('puts the question first and leaves the reply out', () => {
    const m = more({ ...live, hasQuestion: true, question: { id: 'x', questions: [{ question: 'Remove the endpoint?' }] } });
    expect(m.blocks.map((b) => b.label)).toEqual(['Question', 'Background', 'You asked']);
    expect(m.blocks[0].text).toBe('Remove the endpoint?');
  });

  it('keeps what it does not know out', () => {
    const m = more({ id: 'b', state: 'working', lastActivity: ago(0), gitBranch: 'HEAD', modelRef: 'mistral/devstral-2' });
    expect(m).toEqual({ subtitle: undefined, blocks: [], facts: [{ label: 'Model', value: 'devstral-2' }] });
  });
});

describe('newlyWaiting', () => {
  it('lists only sessions that started waiting', () => {
    const items = [{ id: 'a', needsYou: true }, { id: 'b', needsYou: true }, { id: 'c', needsYou: false }];
    expect(newlyWaiting(new Set(['a']), items).map((i) => i.id)).toEqual(['b']);
  });
});
