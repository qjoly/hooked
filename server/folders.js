/*
 * Sidebar folders (folders.json in HOOKED_DIR), shared across clients: [{ id, name, cwd?, defaults? }],
 * in creation order. `cwd` is the project a session launched from the folder's « + » starts in, and
 * `defaults` its other New session picks. Which sessions a folder holds lives in session-meta
 * (`folder`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HOOKED_DIR } from './config.js';
import { clearFolder } from './sessionMeta.js';

const FOLDERS_FILE = path.join(HOOKED_DIR, 'folders.json');
const MAX_FOLDER_NAME = 120;

const cleanName = (name) => (typeof name === 'string' ? name.trim().slice(0, MAX_FOLDER_NAME) : '');

function readFolders() {
  try {
    const list = JSON.parse(fs.readFileSync(FOLDERS_FILE, 'utf8'));
    return list.filter((f) => typeof f?.id === 'string' && f.id && cleanName(f.name));
  } catch (_) {
    return [];
  }
}

function writeFolders(list) {
  try {
    fs.mkdirSync(HOOKED_DIR, { recursive: true });
    fs.writeFileSync(FOLDERS_FILE, JSON.stringify(list, null, 2) + '\n');
  } catch (e) {
    throw new Error('folders.json write failed: ' + (e.message || e));
  }
  return list;
}

function createFolder(name) {
  const clean = cleanName(name);
  if (!clean) throw new Error('invalid folder name');
  return writeFolders([...readFolders(), { id: randomUUID(), name: clean }]);
}

function setFolderCwd(id, cwd) {
  if (cwd !== '' && (typeof cwd !== 'string' || !cwd.startsWith('/'))) throw new Error('invalid folder cwd');
  return writeFolders(readFolders().map((f) => {
    if (f.id !== id) return f;
    const { cwd: _, ...rest } = f;
    return cwd ? { ...rest, cwd: cwd.slice(0, 4096) } : rest;
  }));
}

function renameFolder(id, name) {
  const clean = cleanName(name);
  if (!clean) throw new Error('invalid folder name');
  return writeFolders(readFolders().map((f) => (f.id === id ? { ...f, name: clean } : f)));
}

const DEFAULT_STRINGS = ['provider', 'profile', 'model', 'effort', 'mode'];

// `project` goes to `cwd`. Unknown keys and empty values are dropped, so `{}` clears everything.
function setFolderDefaults(id, defaults) {
  const clean = {};
  for (const key of DEFAULT_STRINGS) {
    if (typeof defaults?.[key] === 'string' && defaults[key].trim()) clean[key] = defaults[key].trim();
  }
  if (typeof defaults?.worktree === 'boolean') clean.worktree = defaults.worktree;
  setFolderCwd(id, typeof defaults?.project === 'string' ? defaults.project.trim() : '');
  return writeFolders(
    readFolders().map((f) => {
      if (f.id !== id) return f;
      const { defaults: _, ...rest } = f;
      return Object.keys(clean).length ? { ...rest, defaults: clean } : rest;
    }),
  );
}

// The sessions are released, not archived.
function deleteFolder(id) {
  clearFolder(id);
  return writeFolders(readFolders().filter((f) => f.id !== id));
}

export { readFolders, createFolder, renameFolder, setFolderCwd, setFolderDefaults, deleteFolder };
