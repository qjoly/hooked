/*
 * The PR approval gate's lifecycle: while `prGate` is on, sessions launched afterwards get these
 * instructions appended to the hooked MCP server's (lifecycle `instructions`, decided at launch),
 * along with the request_pr_approval tool (tools.cjs). The text is part of their prompt prefix:
 * changing a byte changes it.
 */
export const PR_GATE_INSTRUCTIONS =
  'Never open a pull request (`gh pr create`) before the user approved it with the `request_pr_approval` tool. ' +
  'A "yes" in the chat is not enough: several sessions run in parallel, and the approval card is where the user ' +
  'checks the repo, the branch and the changes. Push the branch first, then call the tool with the title and the ' +
  'full description you would open. It waits for the decision, and its answer says what to do: open the PR with ' +
  'the title and body it returns (the user may have edited them), open it as a draft, or open nothing. Showing a ' +
  'draft description the user only asked to see needs no approval.';

export default {
  instructions(settings) {
    return settings.prGate ? PR_GATE_INSTRUCTIONS : null;
  },
};
