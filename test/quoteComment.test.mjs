/*
 * quoteComment (src/lib/quoteComment.js) — the Markdown sent for a comment attached to a passage
 * of a plan or of an agent's reply.
 */
import { describe, it, expect } from 'vitest';
import { quoteComment } from '../src/lib/quoteComment.js';

describe('quoteComment', () => {
  it('quotes the passage and puts the comment below it', () => {
    expect(quoteComment('use a cache', 'why not a queue?')).toBe('> use a cache\n\nwhy not a queue?');
  });

  it('quotes every line of a multi-line passage', () => {
    expect(quoteComment('first\nsecond', 'no')).toBe('> first\n> second\n\nno');
  });

  it('keeps an empty line of the passage inside the quote', () => {
    // A bare empty line would end the blockquote and leave the rest of the passage outside it.
    expect(quoteComment('first\n\nsecond', 'no')).toBe('> first\n>\n> second\n\nno');
  });

  it('separates quote and comment with an empty line', () => {
    // Without it, Markdown reads the comment as a lazy continuation of the quote.
    expect(quoteComment('a', 'b').split('\n')[1]).toBe('');
  });

  it('trims the passage and the comment', () => {
    expect(quoteComment('  a \n', ' b\n')).toBe('> a\n\nb');
  });
});
