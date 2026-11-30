/*
 * Radii and spacing go through the tokens of app.css, so --roundness, --radius-max and --density
 * reach every element. A literal value would silently ignore them.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_CSS = path.join(ROOT, 'src', 'app.css');

function svelteFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...svelteFiles(p));
    else if (e.name.endsWith('.svelte')) out.push(p);
  }
  return out;
}

const FILES = [APP_CSS, ...svelteFiles(path.join(ROOT, 'src')), ...svelteFiles(path.join(ROOT, 'extensions'))];
const DECL = /(?:^|[\s;{"'`])(border(?:-(?:top|bottom)-(?:left|right))?-radius|(?:padding|margin)(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?|gap|row-gap|column-gap)\s*:\s*([^;}"'`\n]+)/gm;

function scan(check) {
  const hits = [];
  for (const f of FILES) {
    const text = fs.readFileSync(f, 'utf8');
    for (const m of text.matchAll(DECL)) {
      if (check(m[1], m[2])) {
        const line = text.slice(0, m.index).split('\n').length;
        hits.push(`${path.relative(ROOT, f)}:${line}  ${m[1]}: ${m[2].trim()}`);
      }
    }
  }
  return hits;
}

describe('theme tokens', () => {
  it('no literal border-radius', () => {
    const hits = scan((prop, value) => prop.endsWith('radius') && /(?<![\w.$}-])(\d+px|\d+%)/.test(value));
    expect(hits, 'use var(--radius-N), var(--radius-pill) or var(--radius-round)').toEqual([]);
  });

  it('no literal padding, margin or gap of 2px and more', () => {
    const hits = scan((prop, value) => !prop.endsWith('radius') && /(?<![\w.$}-])-?([2-9]|\d{2,})px\b/.test(value));
    expect(hits, 'use var(--space-N)').toEqual([]);
  });

  it('every token used is defined', () => {
    const css = fs.readFileSync(APP_CSS, 'utf8');
    const defined = new Set([...css.matchAll(/^\s*(--(?:space|radius)-[\w]+):/gm)].map((m) => m[1]));
    // Several definitions share a line.
    for (const m of css.matchAll(/;\s*(--(?:space|radius)-[\w]+):/g)) defined.add(m[1]);
    const missing = new Set();
    for (const f of FILES) {
      for (const m of fs.readFileSync(f, 'utf8').matchAll(/var\((--(?:space|radius)-[\w]+)\)/g)) {
        if (!defined.has(m[1])) missing.add(`${m[1]} (${path.relative(ROOT, f)})`);
      }
    }
    expect([...missing], 'add the token to the shape and spacing block of app.css').toEqual([]);
  });
});
