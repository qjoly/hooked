// Formats of the composer's bash mode (`!cmd` / `!!cmd`), shared by the agent driver
// (server/agent.js) and the pi transcript reader (server/pi.js). Pure, no import: pi.js must be
// able to read it without pulling agent.js in.

// ANSI escape sequences (colours, cursor moves, window title). Tools usually leave them out here,
// because `spawn` without a PTY makes `isatty()` false, but a `FORCE_COLOR` in the user's profile is
// enough to bring them back. They mean nothing to the model or to a block rendered as HTML.
const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[=>()][0-9A-Za-z]?/g;
const stripAnsi = (s) => String(s).replace(ANSI_RE, '');

// The report of a captured command, as it goes into the session context.
//
// It is a FENCED `console` code block, with the exit code and the folder in the info string. Two
// readers, one format: the model reads an ordinary terminal transcript, and the UI recognises the
// `console` language to render the bubble as a terminal (TerminalBlock.svelte) instead of prose.
function formatLocalCommand(command, code, output, truncated, cwd) {
  const info = ['console', `exit=${code}`];
  if (cwd) info.push(`cwd=${cwd}`);
  if (truncated) info.push('truncated=1');
  const body = stripAnsi(output || '').replace(/\n+$/, '');
  // A fence whose CONTENT holds ``` would break the block: lengthen the delimiter when needed.
  const longest = (body.match(/`{3,}/g) || []).reduce((m, r) => Math.max(m, r.length), 0);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${info.join(' ')}\n$ ${command}\n${body}\n${fence}`;
}

// The fence of an INTERACTIVE terminal. It carries the PTY id: the chat block subscribes to it and
// renders a real terminal. Unlike `console`, the output is NOT copied here: it lives in the PTY, and
// a transcript has no use for the 200 repaints of a TUI. The fence stays readable once the terminal
// is gone (hooked restarted): it still says which command ran, and where.
function formatInteractiveCommand(command, terminalId, cwd) {
  const info = ['pty', `id=${terminalId}`];
  if (cwd) info.push(`cwd=${cwd}`);
  return `\`\`\`${info.join(' ')}\n$ ${command}\n\`\`\``;
}

export { stripAnsi, formatLocalCommand, formatInteractiveCommand };
