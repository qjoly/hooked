/*
 * The PDFs of a transcript, and the messages that carry a reader's comments to the agent. Pure:
 * the server files and the tests share it.
 */
import path from 'node:path';

const PDF_RE = /\.pdf$/i;

// The file arguments of a tool call, whatever the tool and the engine: Read / Write (`file_path`),
// pi's tools and show_pdf (`path`), SendUserFile (`files`). A call naming a PDF is the session
// working on it; a Bash command that writes one is not seen until a tool names the result.
function namedFiles(input) {
  if (!input || typeof input !== 'object') return [];
  const files = [input.file_path, input.path, ...(Array.isArray(input.files) ? input.files : [])];
  return files.filter((f) => typeof f === 'string' && PDF_RE.test(f));
}

// Claude Code: `tool_use` blocks with `input`, the row's `cwd`. pi: `toolCall` blocks with
// `arguments`, no `cwd` (its paths are absolute).
function toolCalls(row) {
  const content = row?.message?.content;
  if (row?.message?.role !== 'assistant' || !Array.isArray(content)) return [];
  return content.filter((b) => b?.type === 'tool_use' || b?.type === 'toolCall').map((b) => b.input ?? b.arguments);
}

/** Feeds transcript rows, lists their PDFs: `{ path, at }`, oldest last mention first. */
export function pdfScanner() {
  const byPath = new Map(); // absolute path → last mention
  return {
    feed(row) {
      if (row?.isSidechain) return;
      for (const input of toolCalls(row)) {
        for (const f of namedFiles(input)) {
          const abs = path.isAbsolute(f) ? path.normalize(f) : typeof row.cwd === 'string' ? path.resolve(row.cwd, f) : null;
          if (!abs) continue;
          byPath.delete(abs);
          byPath.set(abs, row.timestamp || null);
        }
      }
    },
    list() {
      return [...byPath].map(([p, at]) => ({ path: p, at }));
    },
  };
}

export function pdfsInTranscript(rows) {
  const scan = pdfScanner();
  for (const row of rows) scan.feed(row);
  return scan.list();
}

// The reply tool as the session's engine names it: Claude Code defers MCP tools behind ToolSearch,
// which finds one only by its full name; pi registers hooked's tools as `hooked_<name>`.
function replyTool(engine) {
  if (engine === 'claude') return 'mcp__hooked__reply_pdf_comment';
  if (engine === 'pi') return 'hooked_reply_pdf_comment';
  return 'reply_pdf_comment (hooked MCP server)';
}

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function anchorLine(t) {
  if (t.zone) return `Page ${t.page}, on a zone of the page` + (t.image ? ` (picture: ${t.image})` : '');
  return `Page ${t.page}, on “${clip(t.quote.replace(/\s+/g, ' ').trim(), 300)}”`;
}

// How to answer: in the threads, with the literal session id (an agent does not know its hooked
// id) and an HTTP fallback for a session that lacks hooked's MCP server.
function replyInstructions({ sessionId, engine, port }) {
  const body = JSON.stringify({ id: sessionId, action: 'reply', threadId: '<thread_id>', author: 'agent', text: '<your reply>' });
  return (
    `Answer each one in its thread with the hooked tool ${replyTool(engine)} ` +
    `(id: "${sessionId}", thread_id: the id in brackets): what you did, or why not. ` +
    `If that tool is unavailable, POST the reply to the local hooked API instead: ` +
    `curl -sS -X POST http://localhost:${port}/api/pdf/comments -H 'content-type: application/json' -d '${body}'. ` +
    `Keep your chat answer to a one-line summary: the details belong in the threads.`
  );
}

/** The message that sends a batch of comments on `file`. */
export function commentsMessage({ sessionId, engine, port, file, threads }) {
  const items = threads.map((t) => `[${t.id}] ${anchorLine(t)}:\n${t.messages[0].text}`);
  return (
    `Comments on the PDF ${file}, left in hooked's PDF lens. Read the pages they point at when the ` +
    `quote is not enough.\n\n${items.join('\n\n')}\n\n${replyInstructions({ sessionId, engine, port })}`
  );
}

/** The message that sends the reader's answer in a thread the agent already has. */
export function threadReplyMessage({ sessionId, engine, port, thread, text }) {
  return (
    `Reply in PDF comment thread [${thread.id}] (${thread.path}, ${anchorLine(thread).replace(/^Page/, 'page')}):\n${text}\n\n` +
    replyInstructions({ sessionId, engine, port })
  );
}
