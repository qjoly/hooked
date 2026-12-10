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
  ];

  it('keeps live sessions, those waiting for you first', () => {
    const items = panelItems(sessions, { arch: { archived: true } }, NOW);
    expect(items.map((i) => i.id)).toEqual(['q', 'wait', 'w', 'bg']);
    expect(items[0]).toEqual({ id: 'q', title: 'Asks', project: 'infra', status: 'attention', activity: null, needsYou: true });
    expect(items[2]).toMatchObject({ status: 'working', activity: 'Bash', needsYou: false });
    expect(items[3].title).toBe('watch the deploy');
  });

  it('counts what waits for you', () => {
    expect(panelState(panelItems(sessions, {}, NOW))).toMatchObject({ value: 2, label: 'Waiting for you' });
  });
});

describe('newlyWaiting', () => {
  it('lists only sessions that started waiting', () => {
    const items = [{ id: 'a', needsYou: true }, { id: 'b', needsYou: true }, { id: 'c', needsYou: false }];
    expect(newlyWaiting(new Set(['a']), items).map((i) => i.id)).toEqual(['b']);
  });
});
