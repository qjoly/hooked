import { json } from '@sveltejs/kit';
import { findSessionAny, vcsBaseDiff, etagMatches, worktreeBaseFor, attachedWorktrees } from '#lib/server/core.js';

// The Worktree scope of the Review lens: the session's own checkout vs its base, or `root`, a
// worktree attached to the session (session-meta) — never an arbitrary directory.
// The diff is cached on the server, keyed on a fingerprint of the checkout (vcsBaseDiff). The
// ETag names that fingerprint, so a client that sends it back gets a 304 while nothing changed.
// `no-cache` makes a browser revalidate on every read instead of reusing its copy.
export async function GET({ url, request }) {
  const id = url.searchParams.get('id');
  const root = url.searchParams.get('root');
  const s = findSessionAny(id);
  const cwd = !s ? null : root ? (attachedWorktrees(id).includes(root) ? root : null) : s.project;
  const base = cwd ? await worktreeBaseFor(cwd) : null;
  const { value, etag } = await vcsBaseDiff(cwd, base);
  const headers = { 'Cache-Control': 'no-cache' };
  if (etag) headers.ETag = etag;
  if (etag && etagMatches(request.headers.get('if-none-match'), etag)) return new Response(null, { status: 304, headers });
  return json(value, { headers });
}
