/*
 * The PR approval gate's agent tool, request_pr_approval. Offered only while the `prGate` setting is
 * on (extension.json `toolsWhen`), at its historical place, right after show_panel or, without it,
 * show_query (`after`): its description and that place are part of every session's prompt prefix.
 * The wait itself is the core's (server/prApprovals.js, /api/pr-approval): it holds the session's
 * pending ask, like a permission or a question.
 */
'use strict';

module.exports = ({ httpRequest }) => ({ tools: [{
  after: ['show_panel', 'show_query', 'show_audio', 'get_digest', 'get_stats', 'search_sessions'],
  name: 'request_pr_approval',
  description:
    'Asks the user to approve a pull request before you open it. Call it after you pushed the branch and before ' +
    '`gh pr create`. hooked shows the repo, the branch, the title, the description and the changes of the branch ' +
    'in a card on the dashboard and in a window of the desktop app; the user can edit the title and the description. ' +
    'The call waits for the decision. The answer says to open the PR (with the title and body it gives back), to open ' +
    'it as a draft, or to open nothing.',
  inputSchema: {
    type: 'object',
    properties: {
      repo: { type: 'string', description: 'owner/name of the GitHub repository' },
      head: { type: 'string', description: 'Branch the PR comes from (pushed already)' },
      base: { type: 'string', description: 'Branch the PR goes into (default: the repo default branch)' },
      title: { type: 'string', description: 'PR title' },
      body: { type: 'string', description: 'Full PR description, in Markdown' },
      context: { type: 'string', description: 'One line saying which worktree or task this is, so a wrong branch stands out' },
      workdir: { type: 'string', description: 'Absolute path of the checkout (default: your working directory)' },
    },
    required: ['repo', 'head', 'title', 'body'],
    additionalProperties: false,
  },
  run: async (a) => {
    const input = { ...a, workdir: a.workdir || process.cwd() };
    const r = await httpRequest('POST', '/api/pr-approval', { op: 'request', input, launchKey: process.env.HOOKED_LAUNCH_KEY || '' });
    if (!r.ok) return r;
    return { ok: true, data: r.data.text };
  },
}] });
