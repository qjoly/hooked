/*
 * The node extension as a whole: no page, off by default, and the info a hub reads.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { buildNodeInfo, hookedVersion, nodeInfo } from '../server/info.js';
import api from '../api.js';
const { installNodeContext } = await import('./context.mjs');
const CTX = await installNodeContext();

const ROOT = path.join(import.meta.dirname, '..', '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'extension.json'), 'utf8'));

describe('node extension', () => {
  it('has no page and is off by default', () => {
    expect(manifest.page).toBeUndefined();
    expect(manifest).toMatchObject({ id: 'node', api: 1, default: false });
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

  it('serves info, and upstream only while multiMachineDrive is on', async () => {
    const routes = api(CTX);
    expect((await routes.info.GET(new Request('http://h/api/node/info'))).status).toBe(200);
    const r = await routes['upstream/*'].GET(new Request('http://h/api/node/upstream/nodes'), CTX, { path: 'nodes' });
    expect(r.status).toBe(404);
  });
});
