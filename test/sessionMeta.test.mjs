/*
 * Server-side per-session Deck metadata (server/sessionMeta.js) — round-trips through
 * readSessionMeta / writeSessionMeta / setSessionMeta on a throwaway HOOKED_DATA_DIR.
 * Archived + snooze moved from per-browser localStorage to a shared server store.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = path.join(os.tmpdir(), 'hooked-session-meta-test-' + process.pid);
process.env.HOOKED_DATA_DIR = TMP;

let readSessionMeta, writeSessionMeta, setSessionMeta, joinGroup, leaveGroup, setGroupMother, renameGroup, groupMotherOf, groupInfo, moveToFolder, readFolders, createFolder, setFolderCwd, setFolderDefaults, deleteFolder,
  attachWorktree, detachWorktree, attachedWorktrees, reviewCheckoutFor;
beforeAll(async () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  ({ readSessionMeta, writeSessionMeta, setSessionMeta, joinGroup, leaveGroup, setGroupMother, renameGroup, groupMotherOf, groupInfo, moveToFolder,
    attachWorktree, detachWorktree, attachedWorktrees, reviewCheckoutFor } = await import('../server/sessionMeta.js'));
  ({ readFolders, createFolder, setFolderCwd, setFolderDefaults, deleteFolder } = await import('../server/folders.js'));
});

const inOneHour = () => Date.now() + 3600_000;

describe('readSessionMeta', () => {
  it('defaults to an empty map when no file exists', () => {
    expect(readSessionMeta()).toEqual({});
  });
});

describe('setSessionMeta', () => {
  it('archives a session and persists it', () => {
    const map = setSessionMeta('sess-1', { archived: true });
    expect(map['sess-1']).toEqual({ archived: true });
    expect(readSessionMeta()['sess-1']).toEqual({ archived: true });
  });

  it('unarchiving removes the entry when nothing else remains', () => {
    setSessionMeta('sess-2', { archived: true });
    const map = setSessionMeta('sess-2', { archived: false });
    expect(map['sess-2']).toBeUndefined();
    expect(readSessionMeta()['sess-2']).toBeUndefined();
  });

  it('marks a session incognito, and clearing it drops the entry', () => {
    const map = setSessionMeta('sess-incog', { incognito: true });
    expect(map['sess-incog']).toEqual({ incognito: true });
    expect(readSessionMeta()['sess-incog']).toEqual({ incognito: true });
    expect(setSessionMeta('sess-incog', { incognito: false })['sess-incog']).toBeUndefined();
  });

  it('names a session (trimmed, capped), and an empty name drops it', () => {
    expect(setSessionMeta('sess-name', { name: '  Deploy fix  ' })['sess-name']).toEqual({ name: 'Deploy fix' });
    expect(setSessionMeta('sess-name', { name: 'x'.repeat(200) })['sess-name'].name).toHaveLength(120);
    expect(setSessionMeta('sess-name', { archived: true })['sess-name'].name).toHaveLength(120);
    expect(setSessionMeta('sess-name', { name: ' ' })['sess-name']).toEqual({ archived: true });
  });

  it('keeps the incognito flag alongside the other facts', () => {
    setSessionMeta('sess-incog2', { incognito: true });
    const map = setSessionMeta('sess-incog2', { archived: true });
    expect(map['sess-incog2']).toEqual({ archived: true, incognito: true });
  });

  it('stores a future snooze and merges with an archived flag', () => {
    const until = inOneHour();
    setSessionMeta('sess-3', { archived: true });
    const map = setSessionMeta('sess-3', { snoozeUntil: until });
    expect(map['sess-3']).toEqual({ archived: true, snoozeUntil: until });
  });

  it('clearing the snooze (null) keeps the other facts', () => {
    const until = inOneHour();
    setSessionMeta('sess-4', { archived: true, snoozeUntil: until });
    const map = setSessionMeta('sess-4', { snoozeUntil: null });
    expect(map['sess-4']).toEqual({ archived: true });
  });

  it('drops an expired or invalid snooze', () => {
    expect(setSessionMeta('sess-5', { snoozeUntil: Date.now() - 1000 })['sess-5']).toBeUndefined();
    expect(setSessionMeta('sess-6', { snoozeUntil: 'tomorrow' })['sess-6']).toBeUndefined();
  });

  it('caps a snooze pushed absurdly far in the future (30 days)', () => {
    const until = Date.now() + 365 * 24 * 3600_000;
    const map = setSessionMeta('sess-7', { snoozeUntil: until });
    expect(map['sess-7'].snoozeUntil).toBeLessThanOrEqual(Date.now() + 30 * 24 * 3600_000);
    expect(map['sess-7'].snoozeUntil).toBeGreaterThan(Date.now());
  });

  it('rejects a non-string id', () => {
    expect(() => setSessionMeta(42, { archived: true })).toThrow();
  });
});

describe('side quests', () => {
  it('records a dismissed or started quest, keyed by tool call id, keeping the others', () => {
    setSessionMeta('sq-1', { sideQuest: { key: 'toolu_1', state: 'dismissed' } });
    const map = setSessionMeta('sq-1', { sideQuest: { key: 'toolu_2', state: 'started:abc-123' } });
    expect(map['sq-1']).toEqual({ sideQuests: { toolu_1: 'dismissed', toolu_2: 'started:abc-123' } });
  });

  it('drops an unknown state', () => {
    const map = setSessionMeta('sq-2', { sideQuest: { key: 'toolu_1', state: '<script>' } });
    expect(map['sq-2']).toBeUndefined();
  });
});

describe('writeSessionMeta', () => {
  it('sanitizes the whole map: drops empty/expired entries, keeps real facts', () => {
    const until = inOneHour();
    const map = writeSessionMeta({
      a: { archived: true },
      b: { archived: false },
      c: { snoozeUntil: Date.now() - 1 },
      d: { snoozeUntil: until, junk: 'x' },
      e: 'nope',
    });
    expect(map).toEqual({ a: { archived: true }, d: { snoozeUntil: until } });
    expect(readSessionMeta()).toEqual({ a: { archived: true }, d: { snoozeUntil: until } });
  });

  it('ignores non-object input', () => {
    expect(writeSessionMeta(null)).toEqual({});
    expect(writeSessionMeta('nope')).toEqual({});
  });
});

describe('readSessionMeta (expiry)', () => {
  it('prunes a snooze that expired since it was written', () => {
    // Write a raw file with an expired snooze, bypassing sanitize.
    const file = path.join(TMP, 'session-meta.json');
    fs.writeFileSync(file, JSON.stringify({ z: { snoozeUntil: Date.now() - 5000 } }));
    expect(readSessionMeta().z).toBeUndefined();
  });
});

describe('session groups', () => {
  const kids = (map, mother) => Object.keys(map).filter((k) => map[k].groupOf === mother)
    .sort((a, b) => map[a].groupAt - map[b].groupAt);

  it('a lone session is its own mother', () => {
    expect(groupMotherOf('g-lone')).toBe('g-lone');
    expect(groupInfo('g-lone')).toBeNull();
  });

  it('join puts a session under the target mother, in join order', () => {
    joinGroup('g-b', 'g-a');
    const map = joinGroup('g-c', 'g-a');
    expect(kids(map, 'g-a')).toEqual(['g-b', 'g-c']);
    expect(groupMotherOf('g-c')).toBe('g-a');
  });

  it('joining a child nests under it, in the top mother group', () => {
    const map = joinGroup('g-d', 'g-b');
    expect(map['g-d']).toMatchObject({ groupOf: 'g-a', groupParent: 'g-b' });
    expect(map['g-b'].groupParent).toBeUndefined();
  });

  it('joining a mother merges its whole group', () => {
    joinGroup('g-y', 'g-x');
    const map = joinGroup('g-x', 'g-a');
    expect(map['g-x'].groupOf).toBe('g-a');
    expect(map['g-y']).toMatchObject({ groupOf: 'g-a', groupParent: 'g-x' });
  });

  it('keeps other facts on a session that joins a group', () => {
    setSessionMeta('g-arch', { archived: true });
    const map = joinGroup('g-arch', 'g-a');
    expect(map['g-arch']).toMatchObject({ archived: true, groupOf: 'g-a' });
    expect(setSessionMeta('g-arch', { archived: false })['g-arch'].groupOf).toBe('g-a');
    leaveGroup('g-arch');
  });

  it('rename stores the name on the mother, even when addressed through a child', () => {
    const map = renameGroup('g-b', '  Auth refactor  ');
    expect(map['g-a'].groupName).toBe('Auth refactor');
    expect(renameGroup('g-a', '')['g-a']?.groupName).toBeUndefined();
    renameGroup('g-a', 'Auth refactor');
  });

  it('groupInfo describes the group from any member, mother first then join order', () => {
    const info = { mother: 'g-a', name: 'Auth refactor', members: ['g-a', 'g-b', 'g-c', 'g-d', 'g-x', 'g-y'] };
    expect(groupInfo('g-a')).toEqual(info);
    expect(groupInfo('g-d')).toEqual(info);
    expect(groupInfo('g-a', readSessionMeta())).toEqual(info);
  });

  it('setGroupMother swaps roles and moves the name', () => {
    const map = setGroupMother('g-c');
    expect(map['g-c'].groupOf).toBeUndefined();
    expect(map['g-c'].groupName).toBe('Auth refactor');
    expect(map['g-a'].groupOf).toBe('g-c');
    expect(kids(map, 'g-c')[0]).toBe('g-a'); // the former mother becomes the first child
    expect(map['g-b'].groupOf).toBe('g-c');
  });

  it('a child leaving becomes a lone session', () => {
    const map = leaveGroup('g-d');
    expect(map['g-d']).toBeUndefined();
  });

  it('the mother leaving promotes the oldest child', () => {
    const map = leaveGroup('g-c');
    expect(map['g-c']).toBeUndefined();
    expect(map['g-a'].groupOf).toBeUndefined();
    expect(map['g-a'].groupName).toBe('Auth refactor');
    expect(map['g-b'].groupOf).toBe('g-a');
  });

  it('flattens chains and drops cycles on read', () => {
    const map = writeSessionMeta({
      c1: { groupOf: 'c2', groupAt: 1 }, c2: { groupOf: 'c3', groupAt: 2 },
      l1: { groupOf: 'l2' }, l2: { groupOf: 'l1' }, self: { groupOf: 'self' },
    });
    expect(map.c1.groupOf).toBe('c3');
    expect(map.l1).toBeUndefined();
    expect(map.l2).toBeUndefined();
    expect(map.self).toBeUndefined();
  });
});

describe('nested session groups', () => {
  it('nests without a depth limit', () => {
    joinGroup('n-b', 'n-a');
    joinGroup('n-c', 'n-b');
    const map = joinGroup('n-d', 'n-c');
    expect(map['n-d']).toMatchObject({ groupOf: 'n-a', groupParent: 'n-c' });
    expect(groupMotherOf('n-d')).toBe('n-a');
  });

  it('refuses to put a session under its own sub-session', () => {
    const before = readSessionMeta();
    expect(joinGroup('n-b', 'n-d')).toEqual(before);
  });

  it('a moved session takes its sub-sessions along', () => {
    joinGroup('n-y', 'n-x');
    const map = joinGroup('n-b', 'n-y');
    expect(map['n-b']).toMatchObject({ groupOf: 'n-x', groupParent: 'n-y' });
    expect(map['n-c']).toMatchObject({ groupOf: 'n-x', groupParent: 'n-b' });
    expect(map['n-d']).toMatchObject({ groupOf: 'n-x', groupParent: 'n-c' });
    expect(map['n-a']).toBeUndefined();
  });

  it('a child leaving heads a new group with its sub-sessions', () => {
    const map = leaveGroup('n-b');
    expect(map['n-b']).toBeUndefined();
    expect(map['n-c']).toEqual({ groupOf: 'n-b', groupAt: expect.any(Number) });
    expect(map['n-d']).toMatchObject({ groupOf: 'n-b', groupParent: 'n-c' });
  });

  it('a new mother keeps her sub-sessions; the rest stays under the former mother', () => {
    joinGroup('n-e', 'n-b');
    const map = setGroupMother('n-c');
    expect(map['n-c']).toBeUndefined();
    expect(map['n-d']).toEqual({ groupOf: 'n-c', groupAt: expect.any(Number) });
    expect(map['n-b']).toEqual({ groupOf: 'n-c', groupAt: expect.any(Number) });
    expect(map['n-e']).toMatchObject({ groupOf: 'n-c', groupParent: 'n-b' });
  });

  it('the mother leaving promotes her oldest direct child', () => {
    const map = leaveGroup('n-c');
    expect(map['n-b']).toBeUndefined();
    expect(map['n-d']).toEqual({ groupOf: 'n-b', groupAt: expect.any(Number) });
    expect(map['n-e']).toEqual({ groupOf: 'n-b', groupAt: expect.any(Number) });
  });

  it('drops parents outside the group and parent cycles on read', () => {
    const map = writeSessionMeta({
      p1: { groupOf: 'm', groupParent: 'other' }, other: { groupOf: 'm2' },
      p2: { groupOf: 'm', groupParent: 'p3' }, p3: { groupOf: 'm', groupParent: 'p2' },
      p4: { groupOf: 'm', groupParent: 'm' },
    });
    expect(map.p1.groupParent).toBeUndefined();
    expect([map.p2.groupParent, map.p3.groupParent].filter(Boolean).length).toBe(1);
    expect(map.p4.groupParent).toBeUndefined();
  });
});

describe('folders', () => {
  const folderOf = (id) => readSessionMeta()[id]?.folder;
  beforeAll(() => writeSessionMeta({}));

  it('files a group on its mother, which hands it over with the lead', () => {
    joinGroup('kid', 'mum');
    moveToFolder('mum', 'f1');
    setGroupMother('kid');
    expect(folderOf('kid')).toBe('f1');
    expect(folderOf('mum')).toBeUndefined();
    leaveGroup('kid');
    expect(folderOf('mum')).toBe('f1');
    expect(folderOf('kid')).toBe('f1');
  });

  it('takes a child out of its group when it is filed on its own', () => {
    writeSessionMeta({});
    joinGroup('kid', 'mum');
    moveToFolder('kid', 'f2');
    expect(groupMotherOf('kid')).toBe('kid');
    expect(folderOf('kid')).toBe('f2');
  });

  it('follows the target when a filed session joins another group', () => {
    writeSessionMeta({});
    moveToFolder('a', 'f1');
    joinGroup('a', 'b');
    expect(folderOf('a')).toBeUndefined();
  });

  it('releases the sessions of a deleted folder', () => {
    writeSessionMeta({});
    const id = createFolder('  Infra ').at(-1).id;
    expect(readFolders()).toEqual([{ id, name: 'Infra' }]);
    moveToFolder('a', id);
    expect(deleteFolder(id)).toEqual([]);
    expect(folderOf('a')).toBeUndefined();
  });

  it('sets and clears the project a folder starts its sessions in', () => {
    const id = createFolder('Incidents').at(-1).id;
    expect(setFolderCwd(id, '/r/infra').find((f) => f.id === id)).toEqual({ id, name: 'Incidents', cwd: '/r/infra' });
    expect(setFolderCwd(id, '').find((f) => f.id === id)).toEqual({ id, name: 'Incidents' });
    expect(() => setFolderCwd(id, 'relative')).toThrow('invalid folder cwd');
    deleteFolder(id);
  });

  it('keeps the known non-empty defaults of a folder, its project as its cwd, and clears them all', () => {
    const id = createFolder('Hooked').at(-1).id;
    const set = setFolderDefaults(id, { project: ' /repo ', worktree: true, model: '', profile: 'perso', other: 'x' });
    expect(set.find((f) => f.id === id)).toEqual({ id, name: 'Hooked', cwd: '/repo', defaults: { profile: 'perso', worktree: true } });
    expect(setFolderDefaults(id, {}).find((f) => f.id === id)).toEqual({ id, name: 'Hooked' });
    deleteFolder(id);
  });
});

describe('attached worktrees', () => {
  it('attaches a worktree once, in order, and detaching the last one drops the entry', () => {
    attachWorktree('sess-wt', '/repo/wt-a');
    attachWorktree('sess-wt', '/repo/wt-a');
    expect(attachWorktree('sess-wt', '/repo/wt-b')['sess-wt']).toEqual({ worktrees: ['/repo/wt-a', '/repo/wt-b'] });
    expect(attachedWorktrees('sess-wt')).toEqual(['/repo/wt-a', '/repo/wt-b']);
    expect(detachWorktree('sess-wt', '/repo/wt-a')['sess-wt']).toEqual({ worktrees: ['/repo/wt-b'] });
    expect(detachWorktree('sess-wt', '/repo/wt-b')['sess-wt']).toBeUndefined();
    expect(attachedWorktrees('sess-wt')).toEqual([]);
  });

  it('keeps them alongside the other facts', () => {
    attachWorktree('sess-wt2', '/repo/wt');
    expect(setSessionMeta('sess-wt2', { archived: true })['sess-wt2']).toEqual({ archived: true, worktrees: ['/repo/wt'] });
  });

  it('reads a file from the attached worktree holding it, else from the session project', () => {
    attachWorktree('sess-wt3', '/repo/wt');
    expect(reviewCheckoutFor('sess-wt3', '/repo/main', '/repo/wt/src/a.js')).toBe('/repo/wt');
    expect(reviewCheckoutFor('sess-wt3', '/repo/main', '/repo/wt')).toBe('/repo/wt');
    expect(reviewCheckoutFor('sess-wt3', '/repo/main', '/repo/wt-other/a.js')).toBe('/repo/main');
    expect(reviewCheckoutFor('sess-wt3', '/repo/main', 'src/a.js')).toBe('/repo/main');
    expect(reviewCheckoutFor('sess-none', '/repo/main', '/repo/wt/a.js')).toBe('/repo/main');
  });

  it('keeps only distinct absolute paths from a payload', () => {
    const map = writeSessionMeta({ x: { worktrees: ['/ok', 'relative', 42, '/ok', ''] } });
    expect(map.x).toEqual({ worktrees: ['/ok'] });
  });
});
