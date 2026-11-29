/*
 * The node module's scaffolding: no page, behind the multiMachine flag, and the info a hub reads.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import manifest from '../manifest.js';
import { buildNodeInfo, hookedVersion, nodeInfo } from '../server/info.js';
import { GET } from '../api.js';

const ROOT = path.join(import.meta.dirname, '..', '..', '..');

describe('node module', () => {
  it('has no page and sits behind the multiMachine flag', () => {
    expect(manifest.page).toBeUndefined();
    expect(manifest).toMatchObject({ id: 'node', flag: 'multiMachine' });
  });

  it('builds its info from the hostname and the version', () => {
    expect(buildNodeInfo({ hostname: 'MaxBox.local', version: '2.0.0' }))
      .toEqual({ id: 'maxbox.local', label: 'MaxBox.local', version: '2.0.0', role: 'node', hub: null });
    expect(buildNodeInfo({ hostname: 'h', version: '1', hubOn: true }).role).toBe('hub');
  });

  it('announces the configured node id rather than the hostname when connected to a hub', () => {
    expect(buildNodeInfo({ hostname: 'MaxBox.local', version: '2.0.0', nodeId: 'laptop-1' }).id).toBe('laptop-1');
  });

  it('reads hooked\'s version from package.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    expect(hookedVersion()).toBe(pkg.version);
    expect(nodeInfo()).toMatchObject({ version: pkg.version, role: 'node', hub: null });
  });

  it('answers 404 while the flag is off', async () => {
    expect((await GET({})).status).toBe(404);
  });
});
