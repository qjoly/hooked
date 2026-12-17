/**
 * Renders a Markdown artifact from the blocks its server read in the source (`blocks` of
 * GET /api/artifacts/<slug>). Splitting the source here too would name one block and convert
 * another: only what is inside a line of text (bold, links…) is read by hooked.
 *
 * A block is { id, type, lines: [{ parts: [{ text, start }], depth?, ordered?, checked?, continues? }] }:
 * a line is what the reader sees as one, or a list item, and its parts are joined by a space.
 * lib/markdown-edits.js finds the text of this page in the source: both must join text the same way.
 */

import { parseInlineMarkdown, escapeHtml } from '../server/index.js';

const lineText = (line) => line.parts.map((part) => part.text).join(' ');
const lineHtml = (line) => parseInlineMarkdown(lineText(line));
const linesHtml = (lines) => lines.map(lineHtml).join('<br>');

/** @returns {string} the page's body: one element per block, `data-block` its id */
export function renderBlocks(blocks) {
  return blocks.map(renderBlock).join('\n');
}

function renderBlock({ id, type, lines }) {
  const attributes = ` data-block="${Number(id)}" data-block-type="${escapeHtml(type)}"`;
  if (type === 'divider') return `<hr${attributes}>`;
  // No <code> inside: a click between two lines would miss it. A browser drops the first line break.
  if (type === 'code') return `<pre${attributes}>\n${escapeHtml(lines.map(lineText).join('\n'))}</pre>`;
  if (type.endsWith('-list')) return renderList(lines, attributes);
  const heading = /^heading-([1-6])$/.exec(type);
  const tag = heading ? `h${heading[1]}` : type === 'quote' ? 'blockquote' : 'p';
  return `<${tag}${attributes}>${linesHtml(lines)}</${tag}>`;
}

// No white space between the tags: the editor reads the page's text as the source's.
function renderList(lines, attributes) {
  const open = []; // the tag of each list open around the current item
  let html = '';
  for (const line of lines) {
    if (line.continues) {
      html += `<br>${lineHtml(line)}`;
      continue;
    }
    const tag = line.ordered ? 'ol' : 'ul';
    while (open.length > line.depth + 1) html += `</li></${open.pop()}>`;
    if (open.length === line.depth + 1) {
      html += '</li>';
      // A nested list may go from bullets to numbers.
      if (open.at(-1) !== tag) html += `</${open.pop()}>`;
    }
    if (open.length <= line.depth) {
      html += `<${tag}${open.length === 0 ? attributes : ''}>`;
      open.push(tag);
    }
    const checkbox = line.checked === undefined ? '' : `<input type="checkbox" disabled${line.checked ? ' checked' : ''}>`;
    html += `<li${checkbox && ' class="task"'}>${checkbox}${lineHtml(line)}`;
  }
  while (open.length) html += `</li></${open.pop()}>`;
  return html;
}
