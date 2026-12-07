/*
 * Trash of the Claude store: a transcript moves to its project's `bin/` folder, which scanSessions()
 * does not descend into, and moves back on restore. Nothing is ever deleted.
 */
import fs from 'node:fs';
import path from 'node:path';
import { PROJECTS_DIR } from '../config.js';
import { getSummary } from '../transcript.js';
import { readdirSafe, statSafe } from '../util.js';

const TRASH_SUBDIR = 'bin';
const SAFE_ID = /^[A-Za-z0-9._-]+$/;

// Moves the transcript to bin/ and returns its new path. An entry already there is never
// overwritten: the newcomer gets a timestamp suffix.
function trashTranscript(file) {
  const binDir = path.join(path.dirname(file), TRASH_SUBDIR);
  fs.mkdirSync(binDir, { recursive: true });
  let dest = path.join(binDir, path.basename(file));
  if (statSafe(dest)) dest = path.join(binDir, path.basename(file, '.jsonl') + '.' + Date.now() + '.jsonl');
  fs.renameSync(file, dest);
  return dest;
}

// { from, to } once restored, null when the id is not in any bin/. Throws (code 409) when an
// active transcript already has the id.
function restoreTranscript(id, projectsDir = PROJECTS_DIR) {
  if (!SAFE_ID.test(id || '') || id.includes('..')) return null;
  for (const proj of readdirSafe(projectsDir)) {
    const binDir = path.join(projectsDir, proj, TRASH_SUBDIR);
    if (!statSafe(binDir)?.isDirectory()) continue;
    const hit = readdirSafe(binDir).find((f) => f === id + '.jsonl' || f.startsWith(id + '.'));
    if (!hit) continue;
    const from = path.join(binDir, hit);
    const to = path.join(projectsDir, proj, id + '.jsonl');
    if (statSafe(to)) throw Object.assign(new Error('an active transcript already has this id'), { code: 409 });
    fs.renameSync(from, to);
    return { from, to };
  }
  return null;
}

// Trashed transcripts as summaries, with `trashedAt` (the file's mtime).
function listTrashedTranscripts(projectsDir = PROJECTS_DIR) {
  const out = [];
  for (const proj of readdirSafe(projectsDir)) {
    const binDir = path.join(projectsDir, proj, TRASH_SUBDIR);
    if (!statSafe(binDir)?.isDirectory()) continue;
    for (const f of readdirSafe(binDir)) {
      if (!f.endsWith('.jsonl')) continue;
      const fp = path.join(binDir, f);
      const sum = getSummary(fp, f.replace(/\.jsonl$/, '').replace(/\.\d+$/, ''));
      if (!sum) continue;
      const st = statSafe(fp);
      out.push({ ...sum, trashedAt: st ? new Date(st.mtimeMs).toISOString() : null });
    }
  }
  return out;
}

export { trashTranscript, restoreTranscript, listTrashedTranscripts };
