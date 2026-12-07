/*
 * Hand edits made in a diff (src/lib/lineEdit.js): a range of new-side lines is replaced only
 * while it still holds the text the reviewer saw. Shared by the server (which writes) and the
 * Review lens (which shows the result before the diff is read again).
 */
import { describe, it, expect } from 'vitest';
import { replaceLines, indentUnit } from '../src/lib/lineEdit.js';

describe('replaceLines', () => {
  it('replaces the lines in place when they still hold the expected text', () => {
    const r = replaceLines('a\nb\nc\nd\n', { start: 2, end: 3, expected: 'b\nc', text: 'B\nC\nC2' });
    expect(r).toEqual({ content: 'a\nB\nC\nC2\nd\n', start: 2, moved: false });
  });

  it('follows the lines when they moved, as long as they are found once', () => {
    const r = replaceLines('new\nlines\na\nb\nc\n', { start: 2, end: 2, expected: 'b', text: 'B' });
    expect(r).toEqual({ content: 'new\nlines\na\nB\nc\n', start: 4, moved: true });
  });

  it('refuses when the lines are gone or found several times', () => {
    expect(replaceLines('a\nx\nc\n', { start: 2, end: 2, expected: 'b', text: 'B' })).toEqual({ conflict: true });
    expect(replaceLines('x\nb\nb\n', { start: 1, end: 1, expected: 'b', text: 'B' })).toEqual({ conflict: true });
  });

  it('never trusts a lone blank line elsewhere than where it was', () => {
    expect(replaceLines('a\n\nc\n', { start: 2, end: 2, expected: '', text: 'b' }).content).toBe('a\nb\nc\n');
    expect(replaceLines('a\nb\n\n', { start: 2, end: 2, expected: '', text: 'x' })).toEqual({ conflict: true });
  });

  it('removes the lines when the replacement is empty', () => {
    expect(replaceLines('a\nb\nc\n', { start: 2, end: 2, expected: 'b', text: '' }).content).toBe('a\nc\n');
  });

  it('keeps the file without a final newline as it was', () => {
    expect(replaceLines('a\nb', { start: 2, end: 2, expected: 'b', text: 'B' }).content).toBe('a\nB');
  });

  it('writes CRLF lines back into a CRLF file, the last line included', () => {
    const r = replaceLines('a\r\nb\r\nc', { start: 2, end: 3, expected: 'b\r\nc', text: 'B\nC' });
    expect(r.content).toBe('a\r\nB\r\nC');
    expect(replaceLines('a\r\nb\r\n', { start: 1, end: 1, expected: 'a', text: 'A\nA2' }).content).toBe('A\r\nA2\r\nb\r\n');
  });

  it('rejects a range that does not fit the expected text or the file', () => {
    expect(replaceLines('a\nb\n', { start: 1, end: 2, expected: 'a', text: 'x' })).toEqual({ invalid: true });
    expect(replaceLines('a\nb\n', { start: 0, end: 0, expected: 'a', text: 'x' })).toEqual({ invalid: true });
    expect(replaceLines('a\nb\n', { start: 1.5, end: 1.5, expected: 'a', text: 'x' })).toEqual({ invalid: true });
    expect(replaceLines('a\nb\n', { start: 1, end: 1, expected: 'a', text: 3 })).toEqual({ invalid: true });
  });
});

describe('indentUnit', () => {
  it('reads tabs, else the smallest space indent, else two spaces', () => {
    expect(indentUnit(['a', '\tb', '\t\tc'])).toBe('\t');
    expect(indentUnit(['a', '    b', '        c'])).toBe('    ');
    expect(indentUnit(['a', '  b', '    c', ' * doc'])).toBe('  ');
    expect(indentUnit(['a', 'b'])).toBe('  ');
  });
});
