/**
 * Edits of the text a reader sees on a Markdown artifact's page, applied to its source. The
 * artifacts server edits the visible text of HTML and SVG itself, but takes Markdown only whole:
 * hooked renders that page, so hooked maps its text back to the source.
 *
 * The page keeps the source's words as written, so a text node of the page is found in the source as
 * is, with two differences: the lines of a paragraph are joined by a space, and some source is never
 * shown (a link's destination, what marks a block). The server's `blocks` say where each shown text
 * is; without them (an older server), the page is renderMarkdown's. Same rules as the server's
 * text edits otherwise: oldText must match once unless `occurrence` (from 1) picks one, edits apply
 * in order, all or nothing, and the new text goes in as typed.
 */

export class MarkdownEditError extends Error {
  /** @param {{ edit: number, matches: number }} details  index of the failed edit, matches found */
  constructor(message, { edit, matches }) {
    super(message);
    this.name = 'MarkdownEditError';
    this.edit = edit;
    this.matches = matches;
  }
}

const HIDDEN = '\u0000';

/**
 * @param {string} source
 * @param {{ oldText: string, newText: string, occurrence?: number }[]} edits
 * @param {object[]} [blocks]  the server's blocks of `source`, when the page shows them (lib/markdown-blocks.js)
 * @returns {string} the edited source
 */
export function applyMarkdownTextEdits(source, edits, blocks) {
  validateEdits(edits);
  const page = { source, ...(blocks ? shownInBlocks(source, blocks) : shownByRenderMarkdown(source)) };
  return edits.reduce(applyEdit, page).source;
}

function validateEdits(edits) {
  if (!Array.isArray(edits) || edits.length === 0) throw new Error('edits must be a non-empty array');
  edits.forEach((edit, index) => {
    if (typeof edit?.oldText !== 'string' || edit.oldText === '') throw new Error(`Edit ${index}: oldText must be a non-empty string`);
    if (typeof edit.newText !== 'string') throw new Error(`Edit ${index}: newText must be a string`);
    if (edit.occurrence !== undefined && !(Number.isInteger(edit.occurrence) && edit.occurrence >= 1)) {
      throw new Error(`Edit ${index}: occurrence must be an integer from 1`);
    }
  });
}

// A page is { source, text, offsets }: the text it shows, offsets[i] being where the i-th character
// of it starts in the source, and offsets[text.length] where the last one ends.
function applyEdit({ source, text, offsets }, { oldText, newText, occurrence }, index) {
  const matches = [];
  for (let at = text.indexOf(oldText); at !== -1; at = text.indexOf(oldText, at + oldText.length)) matches.push(at);
  if (matches.length === 0) {
    throw new MarkdownEditError(`Edit ${index}: oldText is not in the visible text`, { edit: index, matches: 0 });
  }
  if (occurrence === undefined && matches.length > 1) {
    throw new MarkdownEditError(`Edit ${index}: oldText appears ${matches.length} times in the visible text, pass occurrence to pick one`,
      { edit: index, matches: matches.length });
  }
  if (occurrence > matches.length) {
    throw new MarkdownEditError(`Edit ${index}: occurrence ${occurrence} asked, oldText appears ${matches.length} times`,
      { edit: index, matches: matches.length });
  }
  const from = matches[(occurrence ?? 1) - 1];
  const to = from + oldText.length;
  const start = offsets[from];
  const end = offsets[to];
  const shift = newText.length - (end - start);
  return {
    source: source.slice(0, start) + newText + source.slice(end),
    text: text.slice(0, from) + newText + text.slice(to),
    offsets: offsets.slice(0, from).concat(
      Array.from({ length: newText.length }, (_, i) => start + i),
      offsets.slice(to).map((offset) => offset + shift),
    ),
  };
}

const hideDestinations = (text) => text.replace(/\]\(([^)]*)\)/g, (link, destination) => `](${HIDDEN.repeat(destination.length)})`);

// The text as renderBlocks (lib/markdown-blocks.js) shows it: what the source wraps is joined by a
// space, and a text never spans two lines, except in code.
function shownInBlocks(source, blocks) {
  let text = '';
  const offsets = [];
  let end = 0; // where the last shown text ends in the source: where what follows it starts
  for (const { type, lines } of blocks) {
    lines.forEach(({ parts }, l) => {
      let line = '';
      parts.forEach((part, p) => {
        const separator = p > 0 ? ' ' : type === 'code' && l > 0 ? '\n' : HIDDEN;
        offsets.push(end);
        for (let i = 0; i < part.text.length; i++) offsets.push(part.start + i);
        line += separator + part.text;
        end = part.start + part.text.length;
      });
      text += type === 'code' ? line : hideDestinations(line);
    });
  }
  return { text, offsets: [...offsets, end] };
}

function shownByRenderMarkdown(source) {
  const text = hideDestinations(source.replace(/^[ \t]*```.*$/gm, (line) => HIDDEN.repeat(line.length))).replace(/\n/g, ' ');
  return { text, offsets: Array.from({ length: source.length + 1 }, (_, i) => i) };
}
