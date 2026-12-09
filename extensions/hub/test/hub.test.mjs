/*
 * The hub extension as a whole: its manifest (off by default, the Machines page), a lifecycle that
 * starts and stops on a real context, and its route map.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import lifecycle from '../server/index.js';
import { hubRunning, listNodes } from '../server/hub.js';
import api from '../api.js';
const { installHubContext } = await import('./context.mjs');
const CTX = await installHubContext();

const manifest = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'extension.json'), 'utf8'));
const settingsSpec = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'settings.json'), 'utf8'));

describe('hub extension', () => {
  it('is off by default and brings the Machines page', () => {
    expect(manifest).toMatchObject({ id: 'hub', api: 1, default: false, page: { key: 'machines' } });
    expect(settingsSpec['featureFlags.cheWorkspaces']).toMatchObject({ type: 'bool', default: false });
  });

  it('starts and stops', () => {
    lifecycle.start(CTX);
    expect(hubRunning()).toBe(true);
    lifecycle.applySettings({});
    lifecycle.stop();
    expect(hubRunning()).toBe(false);
    expect(listNodes()).toEqual([]);
  });

  it('serves its routes under /api/hub', () => {
    const routes = api(CTX);
    for (const k of ['nodes', 'nodes/cross-node', 'enroll-codes', 'enroll', 'tunnel', 'tunnel/probe', 'tunnel/leave', 'tunnel/*', 'cross/*', 'journal', 'che/workspaces', 'che/config']) {
      expect(routes, k).toHaveProperty([k]);
    }
  });
});
