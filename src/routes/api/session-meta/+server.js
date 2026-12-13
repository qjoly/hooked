import path from 'node:path';
import { json } from '@sveltejs/kit';
import { readSessionMeta, setSessionMeta, writeSessionMeta, joinGroup, leaveGroup, setGroupMother, renameGroup,
  moveToFolder, attachWorktree, detachWorktree, findLinkedWorktree, mergeRemoteMeta } from '#lib/server/core.js';
import { fail, readJson } from '#lib/server/respond.js';

// Per-session Deck metadata persisted server-side (session-meta.json): archived flag,
// snooze deadline, name. GET returns { meta: { [id]: { archived?, snoozeUntil?, name? } } }.
// POST accepts either { id, archived?, snoozeUntil?, name? } (merge-patch one session) or
// { replace: map } (replace the whole map — one-shot migration of historical
// localStorage state, same scheme as /api/tags).
// Session groups go through { op, id, … }: 'join' (+ target), 'leave', 'mother', 'rename' (+ name).
// 'folder' (+ folder, null to take it out) files the session's group in a sidebar folder.
// Worktrees reviewed in the session's Review lens: 'attach-worktree' / 'detach-worktree' (+ path).
// An attached path is the linked worktree holding `path`, never an arbitrary directory.
export async function GET() {
  // Groups, folder and archive state of the other machines' sessions follow the local ones
  // (server/sessionSources.js); with no source registered this is the local map itself.
  return json({ meta: await mergeRemoteMeta(readSessionMeta()) });
}

export async function POST({ request }) {
  const body = await readJson(request);
  if (!body || typeof body !== 'object') return fail(400, 'invalid request');
  try {
    let meta;
    if (body.op === 'join') meta = joinGroup(body.id, body.target);
    else if (body.op === 'leave') meta = leaveGroup(body.id);
    else if (body.op === 'mother') meta = setGroupMother(body.id);
    else if (body.op === 'rename') meta = renameGroup(body.id, body.name);
    else if (body.op === 'folder') meta = moveToFolder(body.id, body.folder);
    else if (body.op === 'attach-worktree') {
      const wt = typeof body.path === 'string' && path.isAbsolute(body.path) ? await findLinkedWorktree(body.path) : null;
      if (!wt) return fail(400, 'not a linked git worktree');
      meta = attachWorktree(body.id, wt.path);
    }
    else if (body.op === 'detach-worktree') meta = detachWorktree(body.id, body.path);
    else if (body.op) return fail(400, 'unknown op');
    else if (body.replace && typeof body.replace === 'object') meta = writeSessionMeta(body.replace);
    else if (typeof body.id === 'string') meta = setSessionMeta(body.id, body);
    else return fail(400, 'invalid request');
    return json({ ok: true, meta });
  } catch (e) {
    return fail(500, e.message || String(e));
  }
}
