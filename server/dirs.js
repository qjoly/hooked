/*
 * Folder browser of the dashboard: lists the subfolders of a directory on the machine that runs
 * hooked. The new-session form and Settings use it instead of a native OS dialog, which would open
 * on the server's screen (or nowhere, on a headless Linux host) and not in the user's browser.
 *
 * Only folder names are returned, never file contents.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_ENTRIES = 2000;

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } };

// The directory to list: `start` when it is a folder, else its nearest existing parent, else home.
// A relative path or a leading `~` resolves against the home directory.
function resolveStart(start, home = os.homedir()) {
  let p = String(start || '').trim();
  if (!p) return home;
  if (p === '~' || p.startsWith('~/')) p = path.join(home, p.slice(1));
  if (!path.isAbsolute(p)) p = path.join(home, p);
  p = path.resolve(p);
  while (!isDir(p)) {
    const up = path.dirname(p);
    if (up === p) return home;
    p = up;
  }
  return p;
}

// { dir, parent, home, entries: [{ name, path, git }], truncated }. `hidden` keeps dot folders.
function listDirs(start, { hidden = false, home = os.homedir() } = {}) {
  const dir = resolveStart(start, home);
  let ents = [];
  let error = null;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { error = e.code || e.message; }
  const entries = [];
  for (const e of ents) {
    if (!hidden && e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    // A symlink counts when it points to a folder (~/code → /Volumes/…).
    if (!(e.isDirectory() || (e.isSymbolicLink() && isDir(p)))) continue;
    entries.push({ name: e.name, path: p, git: fs.existsSync(path.join(p, '.git')) });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
  const parent = path.dirname(dir);
  return {
    dir,
    parent: parent === dir ? null : parent,
    home,
    git: fs.existsSync(path.join(dir, '.git')),
    entries: entries.slice(0, MAX_ENTRIES),
    truncated: entries.length > MAX_ENTRIES,
    error,
  };
}

export { listDirs, resolveStart };
