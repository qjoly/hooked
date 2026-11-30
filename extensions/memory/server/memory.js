/*
 * Claude Code's persistent memory: each project has a ~/.claude/projects/<slug>/memory/ folder
 * with one .md file per fact (frontmatter name / description / metadata.type, then a markdown
 * body) and a MEMORY.md index. Gathered here for the Memory page.
 */
import fs from 'node:fs';
import path from 'node:path';

const TYPES = ['user', 'feedback', 'project', 'reference'];

// Parses the minimal YAML frontmatter of a memory file. Only what the memory format produces
// (scalars and an indented metadata block), not YAML in general.
function parseFrontmatter(raw) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!m) return { meta: {}, body: raw.trim() };
  const meta = {};
  let inMeta = false;
  for (const line of m[1].split(/\r?\n/)) {
    if (/^metadata:\s*$/.test(line)) { inMeta = true; continue; }
    const kv = /^(\s*)([\w-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, indent, key, rawVal] = kv;
    const val = rawVal.replace(/^["']|["']$/g, '').trim();
    if (inMeta && indent.length > 0) (meta.metadata ||= {})[key] = val;
    else { inMeta = false; meta[key] = val; }
  }
  return { meta, body: m[2].trim() };
}

// Folder slug (`-Users-qjoly-code-perso-hooked`) → the project's real path. The slug is ambiguous
// (a `-` in a folder name looks like a separator), so the exact cwd is read from a transcript,
// falling back to the slug's last segment for display.
function projectInfo(dir, slug) {
  let cwd = null;
  try {
    // The cwd lives in transcript entries; some .jsonl are sidecars without one (`last-prompt`),
    // so the head of each file is scanned until one has it.
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue;
      const fd = fs.openSync(path.join(dir, f), 'r');
      const buf = Buffer.alloc(16384);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const m = /"cwd"\s*:\s*"([^"]+)"/.exec(buf.toString('utf8', 0, n));
      if (m) { cwd = m[1]; break; }
    }
  } catch (_) {}
  const name = cwd ? path.basename(cwd) : (slug.replace(/^-/, '').split('-').pop() || slug);
  return { cwd, name };
}

function readProjectMemories(projectsDir, slug) {
  const memDir = path.join(projectsDir, slug, 'memory');
  let files;
  try { files = fs.readdirSync(memDir); } catch (_) { return null; }
  const memories = [];
  let index = null;
  for (const f of files) {
    if (!f.endsWith('.md')) continue;
    let raw;
    try { raw = fs.readFileSync(path.join(memDir, f), 'utf8'); } catch (_) { continue; }
    if (f === 'MEMORY.md') { index = raw.trim(); continue; }
    const { meta, body } = parseFrontmatter(raw);
    const type = (meta.metadata && meta.metadata.type) || 'reference';
    memories.push({
      file: f,
      name: meta.name || f.replace(/\.md$/, ''),
      description: meta.description || '',
      type: TYPES.includes(type) ? type : 'reference',
      originSessionId: (meta.metadata && meta.metadata.originSessionId) || null,
      body,
    });
  }
  if (!memories.length && !index) return null;
  const { cwd, name } = projectInfo(path.join(projectsDir, slug), slug);
  memories.sort((a, b) => a.name.localeCompare(b.name));
  return { slug, name, cwd, index, memories };
}

// Every memory, grouped by project. `projectsDir` is Claude Code's transcripts folder (ctx.projectsDir).
export function readAllMemories(projectsDir) {
  let slugs;
  try { slugs = fs.readdirSync(projectsDir); } catch (_) { return { projects: [], total: 0, byType: {} }; }
  const projects = [];
  const byType = { user: 0, feedback: 0, project: 0, reference: 0 };
  for (const slug of slugs) {
    const p = readProjectMemories(projectsDir, slug);
    if (!p) continue;
    for (const mem of p.memories) byType[mem.type]++;
    projects.push(p);
  }
  projects.sort((a, b) => b.memories.length - a.memories.length || a.name.localeCompare(b.name));
  const total = projects.reduce((n, p) => n + p.memories.length, 0);
  return { projects, total, byType };
}
