import { json } from '@sveltejs/kit';
import { findSessionAny, buildVcsBaseChanges, worktreeBaseFor, attachedWorktrees } from '#lib/server/core.js';

// The Worktree scope of the Review lens: the session's own checkout vs its base, or `root`, a
// worktree attached to the session (session-meta) — never an arbitrary directory.
export async function GET({ url }) {
  const id = url.searchParams.get('id');
  const root = url.searchParams.get('root');
  const s = findSessionAny(id);
  const cwd = !s ? null : root ? (attachedWorktrees(id).includes(root) ? root : null) : s.project;
  const base = cwd ? await worktreeBaseFor(cwd) : null;
  return json(await buildVcsBaseChanges(cwd, base));
}
