// A real extension context for the tests (server/ext/context.js), installed the way start() does.
// HOOKED_DATA_DIR must be set first (hooked's paths are read once): a temporary one when the test
// file did not set its own (vitest.config.mjs points it at the shared, read-only test/fixtures/data). `over` replaces names, e.g. principalOf to fake the guard.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export async function installNodeContext(over = {}) {
  const shared = path.join(import.meta.dirname, '..', '..', '..', 'test', 'fixtures', 'data');
  if (!process.env.HOOKED_DATA_DIR || path.resolve(process.env.HOOKED_DATA_DIR) === shared) process.env.HOOKED_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-node-test-'));
  const { buildContext } = await import('../../../server/ext/context.js');
  const { useNodeContext } = await import('../server/core.js');
  const ctx = { ...buildContext({ id: 'node', service: false }), ...over };
  useNodeContext(ctx);
  return ctx;
}
