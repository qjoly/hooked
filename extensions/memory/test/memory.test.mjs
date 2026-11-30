import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readAllMemories } from '../server/memory.js';
import api from '../api.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-memory-'));
const write = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(TMP, rel)), { recursive: true });
  fs.writeFileSync(path.join(TMP, rel), text);
};

write('-Users-x-proj/s1.jsonl', JSON.stringify({ type: 'user', cwd: '/Users/x/my-proj' }) + '\n');
write('-Users-x-proj/memory/MEMORY.md', '# Index\n');
write('-Users-x-proj/memory/a.md', '---\nname: Tabs\ndescription: uses tabs\nmetadata:\n  type: feedback\n---\nAlways tabs.\n');
write('-Users-x-proj/memory/b.md', 'No frontmatter here.\n');
write('-Users-x-empty/s.jsonl', '{}\n');

describe('memory', () => {
  it('groups the memories by project, with the cwd read from a transcript', () => {
    const r = readAllMemories(TMP);
    expect(r.total).toBe(2);
    expect(r.byType).toEqual({ user: 0, feedback: 1, project: 0, reference: 1 });
    expect(r.projects).toHaveLength(1);
    expect(r.projects[0]).toMatchObject({ slug: '-Users-x-proj', name: 'my-proj', cwd: '/Users/x/my-proj', index: '# Index' });
    expect(r.projects[0].memories.map((m) => [m.name, m.type, m.body])).toEqual([['b', 'reference', 'No frontmatter here.'], ['Tabs', 'feedback', 'Always tabs.']]);
  });

  it('a missing folder is an empty result', () => {
    expect(readAllMemories(path.join(TMP, 'nope'))).toEqual({ projects: [], total: 0, byType: {} });
  });

  it('GET /api/memory reads ctx.projectsDir', async () => {
    const routes = api({ projectsDir: TMP, json: (v) => v });
    expect((await routes[''].GET()).total).toBe(2);
  });
});
