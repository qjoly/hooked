// The core's facade (server/ext/context.js) the GitHub extension's modules share, handed over by
// the lifecycle and by api.js (a live binding: every module sees the same one).
export let ctx = null;
export function useGithubContext(c) { ctx = c; }
