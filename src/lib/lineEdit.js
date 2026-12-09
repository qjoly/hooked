// Hand edits made in a diff: lines `start`–`end` (1-based, new side) are replaced by `text`,
// but only while they still hold `expected`, the text the reviewer had on screen. Shared by the
// server, which writes the file, and the Review lens, which shows the result before the diff is
// read again — so both land on the same content.
import { reanchor } from './reviewAnchor.js';

const stripCR = (l) => (l.endsWith('\r') ? l.slice(0, -1) : l);

/**
 * @param {string} content the whole file
 * @param {{ start: number, end: number, expected: string, text: string }} edit
 * @returns {{ content: string, start: number, moved: boolean } | { conflict: true } | { invalid: true }}
 *   `start` is where the lines were found: the edit follows them when the code above moved
 *   since the diff was read, as a review thread does (reanchor).
 */
export function replaceLines(content, { start, end, expected, text }) {
  if (typeof content !== 'string' || typeof expected !== 'string' || typeof text !== 'string') return { invalid: true };
  const want = expected.split('\n').map(stripCR);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end - start + 1 !== want.length) return { invalid: true };

  const lines = content.split('\n');
  const at = locate(lines.map(stripCR), want, start);
  if (at == null) return { conflict: true };

  // A CRLF file gets CRLF lines back. A textarea hands everything over with bare '\n', and the
  // last line of a file has no terminator to give it.
  const crlf = lines.length > 1 && lines.slice(0, -1).every((l) => l.endsWith('\r'));
  const last = at - 1 + want.length === lines.length;
  // An empty editor means "no lines here any more", not "one blank line".
  const repl = text === '' ? [] : text.split('\n').map(stripCR);
  const out = repl.map((l, i) => (crlf && !(last && i === repl.length - 1) ? l + '\r' : l));
  return {
    content: [...lines.slice(0, at - 1), ...out, ...lines.slice(at - 1 + want.length)].join('\n'),
    start: at,
    moved: at !== start,
  };
}

function locate(lines, want, start) {
  const snippet = want.join('\n');
  // reanchor trusts an empty snippet without looking; a lone blank line is checked where it was.
  if (snippet === '') return lines[start - 1] === '' ? start : null;
  const r = reanchor({ start, end: start + want.length - 1, snippet }, lines);
  return r.outdated ? null : r.start;
}

// What Tab inserts in a file: a tab when the file indents with tabs, else its smallest space
// indent (one-space indents are JSDoc continuations, not a unit), else two spaces.
export function indentUnit(lines) {
  let tabs = 0, spaces = 0, unit = 0;
  for (const l of lines) {
    if (l.startsWith('\t')) { tabs++; continue; }
    const n = l.length - l.trimStart().length;
    if (n >= 2 && l.trim()) { spaces++; if (!unit || n < unit) unit = n; }
  }
  if (tabs > spaces) return '\t';
  return ' '.repeat(unit || 2);
}
