/**
 * Edits of the text a reader sees on a Markdown artifact's page, applied to its source.
 */

import { describe, it, expect } from 'vitest';
import { applyMarkdownTextEdits, MarkdownEditError } from '../lib/markdown-edits.js';

const edit = (source, oldText, newText, occurrence) => applyMarkdownTextEdits(source, [{ oldText, newText, occurrence }]);
const failure = (fn) => {
  try { fn(); } catch (err) { return err; }
  throw new Error('expected a failure');
};

describe('applyMarkdownTextEdits', () => {
  it('replaces words and keeps the markup around them', () => {
    expect(edit('# Title\n\nHello **world**, see [docs](https://x.dev)', 'world', 'there'))
      .toBe('# Title\n\nHello **there**, see [docs](https://x.dev)');
  });

  it('reads the lines of a paragraph joined by a space, as the page shows them', () => {
    expect(edit('First line\nsecond line\n\nNext', 'line second', 'line, then the second'))
      .toBe('First line, then the second line\n\nNext');
  });

  it('never matches a link destination or a code fence line', () => {
    expect(edit('[docs](https://x.dev/docs)\n\n```docs\nrun docs\n```', 'docs', 'guide', 1))
      .toBe('[guide](https://x.dev/docs)\n\n```docs\nrun docs\n```');
    expect(failure(() => edit('[a](https://x.dev/docs)', 'docs', 'guide')).matches).toBe(0);
  });

  it('refuses an ambiguous edit without occurrence, and picks the given occurrence', () => {
    const source = '- TBD\n- TBD\n- TBD';
    const ambiguous = failure(() => edit(source, 'TBD', 'Done'));
    expect(ambiguous).toBeInstanceOf(MarkdownEditError);
    expect(ambiguous.matches).toBe(3);
    expect(edit(source, 'TBD', 'Done', 2)).toBe('- TBD\n- Done\n- TBD');
    expect(failure(() => edit(source, 'TBD', 'Done', 4)).matches).toBe(3);
  });

  it('applies edits in order and reports the one that failed', () => {
    expect(applyMarkdownTextEdits('a', [{ oldText: 'a', newText: 'b' }, { oldText: 'b', newText: 'c' }])).toBe('c');
    const err = failure(() => applyMarkdownTextEdits('a', [{ oldText: 'a', newText: 'b' }, { oldText: 'a', newText: 'c' }]));
    expect(err).toBeInstanceOf(MarkdownEditError);
    expect({ edit: err.edit, matches: err.matches }).toEqual({ edit: 1, matches: 0 });
  });

  it.each([
    ['no edit', []],
    ['an empty oldText', [{ oldText: '', newText: 'x' }]],
    ['a newText that is not a string', [{ oldText: 'a', newText: 1 }]],
    ['an occurrence of 0', [{ oldText: 'a', newText: 'b', occurrence: 0 }]],
  ])('rejects %s as invalid input, not as a mismatch', (_, edits) => {
    const err = failure(() => applyMarkdownTextEdits('a', edits));
    expect(err).not.toBeInstanceOf(MarkdownEditError);
  });
});
