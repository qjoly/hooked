// The web UI's view of another machine's session (src/lib/remote.js): badged and read-only in V1,
// a local session untouched.
import { describe, it, expect } from 'vitest';
import { isRemote, machineLabel, canDrive, canOpenHere, splitByMachine, launchMachines, launchedSession } from '../src/lib/remote.js';
import { apiBase, imageUrl, launch, getProviderOptions } from '../src/lib/api.js';

describe('remote sessions in the UI', () => {
  const local = { id: 'l-1' };
  const remote = { id: 'r-1', node: 'mini', nodeLabel: 'mini.lan' };
  const drive = { featureFlags: { multiMachineDrive: true } };

  it('leaves a local session alone', () => {
    expect(isRemote(local)).toBe(false);
    expect(machineLabel(local)).toBe('');
    expect(canDrive(local, {})).toBe(true);
    expect(canDrive(null, {})).toBe(true);
  });

  it('names the machine and is read-only until multiMachineDrive', () => {
    expect(isRemote(remote)).toBe(true);
    expect(machineLabel(remote)).toBe('mini.lan');
    expect(machineLabel({ id: 'x', node: 'box' })).toBe('box');
    expect(canDrive(remote, {})).toBe(false);
    expect(canDrive(remote, drive)).toBe(true);
  });

  it('never opens a window here for another machine\'s session', () => {
    expect(canOpenHere(local)).toBe(true);
    expect(canOpenHere(remote)).toBe(false);
  });

  it('splits a bulk action by machine, this machine first', () => {
    const sessions = [local, remote, { id: 'r-2', node: 'mini' }, { id: 'b-1', node: 'box' }];
    expect(splitByMachine(['r-1', 'b-1', 'l-1', 'r-2', 'unknown'], sessions)).toEqual([
      { node: null, ids: ['l-1', 'unknown'] },
      { node: 'box', ids: ['b-1'] },
      { node: 'mini', ids: ['r-1', 'r-2'] },
    ]);
  });

  it('offers Local and the online machines, nothing without a machine', () => {
    expect(launchMachines([])).toEqual([]);
    expect(launchMachines(null)).toEqual([]);
    expect(launchMachines([{ id: 'mini', label: 'Mini', status: 'online' }, { id: 'box', status: 'offline' }]))
      .toEqual([{ id: null, label: 'Local' }, { id: 'mini', label: 'Mini' }]);
  });

  it('finds the launched session on its machine only', () => {
    const t = new Date(Date.now()).toISOString();
    const list = [{ id: 'a', project: '/p', lastActivity: t }, { id: 'b', project: '/p', lastActivity: t, node: 'mini' }];
    expect(launchedSession(list, { node: 'mini', cwd: '/p', since: Date.now() - 1000 })?.id).toBe('b');
    expect(launchedSession(list, { node: null, cwd: '/p', since: Date.now() - 1000 })?.id).toBe('a');
    expect(launchedSession(list, { node: 'mini', cwd: '/p', since: 0, id: 'a' })).toBeNull();
    expect(launchedSession(list, { node: 'box', cwd: '/p', since: 0 })).toBeNull();
  });
});

describe('apiBase', () => {
  it('is empty for this machine, /n/<node> for another', () => {
    expect(apiBase(null)).toBe('');
    expect(apiBase('')).toBe('');
    expect(apiBase('mini')).toBe('/n/mini');
    expect(apiBase('a b')).toBe('/n/a%20b');
    expect(imageUrl('/x.png')).toBe('/api/image?path=%2Fx.png');
    expect(imageUrl('/x.png', 'mini')).toBe('/n/mini/api/image?path=%2Fx.png');
  });

  it('sends a launch and the pickers to the chosen machine', async () => {
    const calls = [];
    const orig = globalThis.fetch;
    globalThis.fetch = async (url, opts) => { calls.push([url, opts?.method || 'GET']); return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }); };
    try {
      await launch({ cwd: '/p' });
      await launch({ cwd: '/p' }, 'mini');
      await getProviderOptions('pi', true, 'mini');
      await getProviderOptions('pi', true);
    } finally {
      globalThis.fetch = orig;
    }
    expect(calls).toEqual([
      ['/api/launch', 'POST'],
      ['/n/mini/api/launch', 'POST'],
      ['/n/mini/api/provider-options?provider=pi', 'GET'],
      ['/api/provider-options?provider=pi', 'GET'],
    ]);
  });
});
