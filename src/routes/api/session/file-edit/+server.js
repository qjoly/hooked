import { findSessionAny, editFileLines, reviewCheckoutFor } from '#lib/server/core.js';
import { ok, fail, readJson } from '#lib/server/respond.js';

// Lines rewritten by hand in the Review lens' diff, written to the working tree.
// POST { id, file, start, end, expected, text } → { ok, start, moved }; 409 when those lines are
// no longer what the reviewer saw. `file` is absolute, confined to the session's repositories, or
// to the attached worktree holding it.
export async function POST({ request }) {
  const body = await readJson(request);
  if (!body || typeof body.id !== 'string' || !body.id) return fail(400, 'invalid request');
  const project = findSessionAny(body.id)?.project;
  if (!project) return fail(404, 'session not found');
  const cwd = reviewCheckoutFor(body.id, project, body.file);
  const r = await editFileLines(cwd, body);
  return r.error ? fail(r.status, r.error) : ok({ start: r.start, moved: r.moved });
}
