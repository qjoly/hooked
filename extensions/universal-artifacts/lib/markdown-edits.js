/**
 * Edits of the text a reader sees on a Markdown artifact's page, applied to its source. The
 * artifacts server edits the visible text of HTML and SVG itself, but takes Markdown only whole:
 * hooked renders that page (renderMarkdown), so hooked maps its text back to the source.
 *
 * renderMarkdown keeps the source's words as written, so a text node of the page is found in the
 * source as is, with two differences: the lines of a paragraph are joined by a space, and some
 * source is never shown (a link's destination, a code fence line). Same rules as the server's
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
 * @returns {string} the edited source
 */
export function applyMarkdownTextEdits(source, edits) {
  validateEdits(edits);
  return edits.reduce((current, edit, index) => applyEdit(current, edit, index), source);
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

function applyEdit(source, { oldText, newText, occurrence }, index) {
  const visible = visibleText(source);
  const matches = [];
  for (let at = visible.indexOf(oldText); at !== -1; at = visible.indexOf(oldText, at + oldText.length)) matches.push(at);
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
  const start = matches[(occurrence ?? 1) - 1];
  return source.slice(0, start) + newText + source.slice(start + oldText.length);
}

// As long as the source, so that an index in it is the same index in the source.
function visibleText(source) {
  return source
    .replace(/^[ \t]*```.*$/gm, (line) => HIDDEN.repeat(line.length))
    .replace(/\]\(([^)]*)\)/g, (link, destination) => `](${HIDDEN.repeat(destination.length)})`)
    .replace(/\n/g, ' ');
}
