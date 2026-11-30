/*
 * The PR approval gate's lifecycle: while `prGate` is on and the pr-gate binary is installed
 * (HOOKED_DIR/bin/pr-gate, built by `mise run pr-gate`), sessions launched afterwards get these
 * instructions appended to the hooked MCP server's (lifecycle `instructions`, decided at launch).
 * The text is part of their prompt prefix: changing a byte changes it.
 */
import fs from 'node:fs';
import path from 'node:path';

let ctx = null;

export function prGateInstructions(bin) {
  return [
    `Never open a pull request (\`gh pr create\`) before the user approved it in the pr-gate window. A "yes" in the chat is not enough: several sessions run in parallel, and the window is where the user checks which repo and branch a PR is for. Showing a draft the user only asked to see needs no gate.`,
    'To ask, write a JSON file with the fields you know: `repo` (owner/name), `head`, `base`, `title`, `body` (the full description), `context` (one line saying which worktree or session this is, so a wrong branch stands out), `workdir` (your working directory) and `session` (your session id, if you know it). Then run `' + bin + ' --input <that file> --output <answer file>`, both files from `mktemp` since other sessions use the gate too.',
    'It blocks until the user decides; one window queues the requests of every session. Read `title` and `body` back from the answer file, since the user may have edited them, and act on the exit code: `0` run `gh pr create` with them, `10` the same with `--draft`, `20` (denied) or `1` (window closed) open nothing and wait for a new instruction.',
  ].join('\n\n');
}

export default {
  start(c) { ctx = c; },
  instructions(settings) {
    if (!settings.prGate) return null;
    const bin = path.join(ctx.hookedDir, 'bin', 'pr-gate');
    let file = false;
    try { file = fs.statSync(bin).isFile(); } catch (_) { /* not built */ }
    return file ? prGateInstructions(bin) : null;
  },
};
