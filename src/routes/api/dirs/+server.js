import { json } from '@sveltejs/kit';
import { listDirs } from '#lib/server/core.js';

// Folder browser: the subfolders of `path` (default: home) on the machine that runs hooked.
export function GET({ url }) {
  const q = url.searchParams;
  return json(listDirs(q.get('path') || '', { hidden: q.get('hidden') === '1' }));
}
