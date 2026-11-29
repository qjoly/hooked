/*
 * The hub module's scaffolding: behind the multiMachine flag, a lifecycle that starts and stops, and
 * GET /api/hub/nodes closed while the flag is off (the fixture settings have it off).
 */
import { describe, it, expect } from 'vitest';
import manifest from '../manifest.js';
import lifecycle from '../server/index.js';
import { hubRunning, listNodes } from '../server/hub.js';
import { GET } from '../api.js';

describe('hub module', () => {
  it('sits behind the multiMachine flag and brings the Machines page', () => {
    expect(manifest).toMatchObject({ id: 'hub', page: 'machines', flag: 'multiMachine' });
  });

  it('starts and stops', () => {
    lifecycle.start({ service: false, settings: {} });
    expect(hubRunning()).toBe(true);
    lifecycle.applySettings({});
    lifecycle.stop();
    expect(hubRunning()).toBe(false);
    expect(listNodes()).toEqual([]);
  });

  it('answers 404 while the flag is off', async () => {
    const r = await GET({});
    expect(r.status).toBe(404);
  });
});
