import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

// server/index.js re-exports its modules with `export *`. Two modules exporting the same name make
// it ambiguous: native ESM drops it from the barrel without a word, and the production build
// (rolldown) fails on it (AMBIGUOUS_EXTERNAL_NAMESPACES). Seen with startPiLogin in piAccounts.js
// and piMcp.js: every test passed, the image build broke. A name re-exported as the same binding
// is fine. Checked in a plain node process: Vitest's module runner lets the last module win
// instead, so the loss does not show inside a test.
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const SCRIPT = `
import fs from 'node:fs';
const src = fs.readFileSync('server/index.js', 'utf8');
const mods = [...src.matchAll(/export \\* from '(\\.\\/[^']+)'/g)].map((m) => m[1]);
const barrel = await import('./server/index.js');
const lost = [];
for (const m of mods) {
  const ns = await import('./server/' + m.slice(2));
  for (const name of Object.keys(ns)) if (name !== 'default' && !(name in barrel)) lost.push(name + ' (' + m + ')');
}
process.stdout.write(JSON.stringify(lost));
process.exit(0);
`;

test('no name is lost to an ambiguous export * in the server barrel', () => {
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', SCRIPT], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  expect(JSON.parse(out)).toEqual([]);
}, 60000);
