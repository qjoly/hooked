/**
 * The Markdown for a comment attached to a selected passage: the passage as a blockquote, then the
 * comment. The empty line between them matters: Markdown would otherwise read the comment as a
 * lazy continuation of the quote.
 */
export function quoteComment(quote, comment) {
  const quoted = quote
    .trim()
    .split('\n')
    .map((line) => (line.trim() ? '> ' + line : '>'))
    .join('\n');
  return quoted + '\n\n' + comment.trim();
}
