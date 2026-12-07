// Hand edits from the Review lens: the reviewer rewrites a few lines of a file right in its
// diff, and they are written to the working tree. The only route of hooked that writes into a
// project, so it is held tight: the file must already exist inside one of the session's
// detected repositories (realpath first, as /api/session/source reads), and the lines must still
// be the ones the reviewer saw (replaceLines). Claude Code sees the change on its own: the CLI
// notices that a file it read was modified and refuses an Edit built on the stale read.
import fs from 'node:fs';
import { repoOf } from './symbols.js';
import { replaceLines } from '../src/lib/lineEdit.js';

// Far above the diff's own cap (FILE_MAX in vcsDiff.js): an edit only ever touches lines the
// diff showed, but the whole file is read and written back.
const EDIT_MAX_BYTES = 8 * 1024 * 1024;

/**
 * @param {string} cwd the session's project
 * @param {{ file: string, start: number, end: number, expected: string, text: string }} edit
 * @returns {Promise<{ ok: true, start: number, moved: boolean } | { status: number, error: string }>}
 */
export async function editFileLines(cwd, { file, start, end, expected, text } = {}) {
  const at = await repoOf(cwd, file);
  if (!at) return { status: 403, error: 'not a file of this session' };
  let stat;
  try { stat = fs.statSync(at.real); } catch (_) { return { status: 404, error: 'file not found' }; }
  if (!stat.isFile()) return { status: 403, error: 'not a file of this session' };
  if (stat.size > EDIT_MAX_BYTES || (typeof text === 'string' && text.length > EDIT_MAX_BYTES)) {
    return { status: 413, error: 'file too large to edit here' };
  }

  const buf = fs.readFileSync(at.real);
  if (buf.includes(0)) return { status: 415, error: 'binary file' };
  const r = replaceLines(buf.toString('utf8'), { start, end, expected, text });
  if (r.invalid) return { status: 400, error: 'invalid edit' };
  if (r.conflict) return { status: 409, error: 'these lines changed on disk since the diff was read' };

  // In place, not tmp + rename: the file keeps its inode, mode and hard links, as an editor's save.
  fs.writeFileSync(at.real, r.content);
  return { ok: true, start: r.start, moved: r.moved };
}
