import { json } from '@sveltejs/kit';
import { buildVcsBranchChanges, extensionOffResponse, getPrApproval } from '#lib/server/core.js';

// The changes of a pending approval's branch against its base, like a PR's "Files changed":
// { vcs, root, branch, base, mergeBase, merged, commits, range, changes }. The branch and the base
// are checked against the checkout's own branches by buildVcsBranchChanges.
export async function GET({ url }) {
  const off = await extensionOffResponse('pr-gate');
  if (off) return off;
  const a = getPrApproval(url.searchParams.get('id'));
  if (!a) return json({ error: 'no pending pull request approval with this id' }, { status: 404 });
  if (!a.workdir || !a.head) return json({ changes: [], commits: [] });
  return json(await buildVcsBranchChanges(a.workdir, a.head, a.base || null));
}
