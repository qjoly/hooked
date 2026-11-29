// The web UI's view of another machine's session (src/lib/remote.js): badged and read-only in V1,
// a local session untouched.
import { describe, it, expect } from 'vitest';
import { isRemote, machineLabel, canDrive } from '../src/lib/remote.js';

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
});
