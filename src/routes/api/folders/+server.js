import { json } from '@sveltejs/kit';
import { readFolders, createFolder, renameFolder, setFolderCwd, setFolderDefaults, deleteFolder, readSessionMeta, mergeRemoteFolders } from '#lib/server/core.js';
import { fail, readJson } from '#lib/server/respond.js';

// Sidebar folders. POST { op: 'create', name } | { op: 'rename', id, name } | { op: 'cwd', id, cwd }
// | { op: 'defaults', id, defaults } | { op: 'delete', id };
// every answer carries the session meta too, which a delete changes.
export async function GET() {
  return json({ folders: await mergeRemoteFolders(readFolders()) });
}

export async function POST({ request }) {
  const body = await readJson(request);
  if (!body || typeof body !== 'object') return fail(400, 'invalid request');
  try {
    let folders;
    if (body.op === 'create') folders = createFolder(body.name);
    else if (body.op === 'rename') folders = renameFolder(body.id, body.name);
    else if (body.op === 'cwd') folders = setFolderCwd(body.id, body.cwd);
    else if (body.op === 'defaults') folders = setFolderDefaults(body.id, body.defaults);
    else if (body.op === 'delete') folders = deleteFolder(body.id);
    else return fail(400, 'unknown op');
    return json({ ok: true, folders, meta: readSessionMeta() });
  } catch (e) {
    return fail(500, e.message || String(e));
  }
}
