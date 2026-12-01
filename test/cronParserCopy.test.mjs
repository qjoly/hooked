// The Cron extension cannot import the core, so it ships its own copy of the cron parser that the
// core's scheduled tasks in a session use (src/lib/cron.js). The two must not drift apart.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';

describe('cron parser copies', () => {
  it('the Cron extension parser is the core one, byte for byte', () => {
    const core = fs.readFileSync(new URL('../src/lib/cron.js', import.meta.url), 'utf8');
    const ext = fs.readFileSync(new URL('../extensions/cron/lib/cron.js', import.meta.url), 'utf8');
    expect(ext).toBe(core);
  });
});
