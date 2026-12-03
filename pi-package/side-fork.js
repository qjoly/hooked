// Loaded only into hooked's side forks of a pi session (server/piAgent.js, piSideFork): the fork
// keeps the parent's tools declared, so its prompt prefix stays the same, but refuses every call.
export default function hookedSideFork(pi) {
  pi.on('tool_call', async () => ({ block: true, reason: 'Not available in this review: answer from the conversation above.' }));
}
