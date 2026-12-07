/*
 * Errors that end an agent turn: how to show them, and which ones are worth an automatic retry.
 * PURE (tested without a session).
 *
 * An ACP agent passes the model API's error text through as is. Behind a CDN, the body of a 5xx
 * is often a whole HTML page (Cloudflare's 520 page, say), which the conversation would render as
 * markdown. `errorSummary` keeps one plain line instead.
 *
 * A temporary failure of the model API (5xx, 429, a dropped connection) stops the turn with
 * nothing wrong on the session's side: hooked sends the turn again, at most RETRY_MAX times in a
 * row, waiting longer each time (`retryDelayMs`).
 */

const RETRY_MAX = 3;
const RETRY_DELAYS = [5_000, 20_000, 60_000];

// `Status 520`, `status code 503`, `HTTP 502`, `HTTP/1.1 429`, `(529)`…
const STATUS_RE = /\b(?:status(?:\s*code)?|http(?:\/\d(?:\.\d)?)?|error code)\s*[:=]?\s*(429|5\d\d)\b/i;
const WORDS_RE = /\b(?:overloaded|rate.?limit(?:ed)?|too many requests|service unavailable|bad gateway|gateway time-?out|internal server error|temporarily unavailable|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|EPIPE|socket hang up|fetch failed|network error|connection (?:reset|closed|error))\b/i;

function isTransientError(message) {
  const s = String(message || '');
  return STATUS_RE.test(s) || WORDS_RE.test(s);
}

// Wait before retry number `attempt` (1-based).
function retryDelayMs(attempt) {
  return RETRY_DELAYS[Math.min(Math.max(attempt, 1), RETRY_DELAYS.length) - 1];
}

const decode = (s) => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));

// One plain line for the conversation: an HTML body becomes its <title>, newlines and markdown
// that would start a block (headings, lists, quotes) are flattened, angle brackets escaped.
function errorSummary(message, max = 600) {
  let s = String(message || '');
  const html = s.search(/<(?:!doctype|html|head|body|title|h1|div)\b/i);
  if (html >= 0) {
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(s);
    const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(s);
    const pick = (m) => (m ? decode(m[1].replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim() : '');
    const what = pick(title) || pick(h1);
    s = s.slice(0, html).replace(/\s*Body:\s*$/i, '').trim() + (what ? ` (${what})` : ' (HTML page)');
  }
  s = s.replace(/\s+/g, ' ').trim().replace(/</g, '\\<');
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

export { RETRY_MAX, isTransientError, retryDelayMs, errorSummary };
