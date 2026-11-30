// Where extension tools land in a session's list (mcp/extensionTools.cjs mergeTools): at their
// historical place in the core list (`after`), else after it.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const { mergeTools } = createRequire(import.meta.url)('../mcp/extensionTools.cjs');
const t = (name, after) => ({ name, ...(after ? { after } : {}) });
const names = (core, ext) => mergeTools(core.map((n) => t(n)), ext).map((x) => x.name);

describe('mergeTools', () => {
  it('places an anchored tool right after its anchor, an unanchored one after the core', () => {
    expect(names(['a', 'b', 'c'], [t('x'), t('y', 'a')])).toEqual(['a', 'y', 'b', 'c', 'x']);
  });

  it('takes the first anchor offered, and follows chains whatever the file order', () => {
    const ext = [t('q', ['s3', 'd', 'b']), t('s1', ['d', 'b']), t('s2', 's1'), t('s3', 's2'), t('d', 'b')];
    expect(names(['a', 'b', 'c'], ext)).toEqual(['a', 'b', 'd', 's1', 's2', 's3', 'q', 'c']);
    // Without s1..s3 (their extension off), q falls back to d.
    expect(names(['a', 'b', 'c'], [t('q', ['s3', 'd', 'b']), t('d', 'b')])).toEqual(['a', 'b', 'd', 'q', 'c']);
  });

  it('keeps the file order of tools anchored to the same tool', () => {
    expect(names(['a', 'b'], [t('x', 'a'), t('y', 'a')])).toEqual(['a', 'x', 'y', 'b']);
  });

  it('serves a tool whose anchors are all missing, or a cycle, after the core, in file order', () => {
    expect(names(['a'], [t('x', 'zz'), t('p', 'q'), t('q', 'p'), t('y')])).toEqual(['a', 'x', 'p', 'q', 'y']);
  });

  it('hands back the tool definitions themselves (tools/list maps name, description and schema only)', () => {
    const x = t('x', 'a');
    expect(mergeTools([t('a')], [x])[1]).toBe(x);
  });
});
