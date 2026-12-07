/*
 * Skills explorer: every SKILL.md the agents can load, with its source (user, project, plugin).
 * Read straight from disk; the bundled skills (/simplify, /loop…) live in the binary and are not listed.
 */
import fs from 'node:fs';
import path from 'node:path';

// The core's facade (server/ext/context.js): skillRoots, hookedDir, extensionActive. Set by api.js.
let ctx = null;
export function useSkillsContext(c) { ctx = c; }

const MAX_FILES = 200;

// Minimal YAML: `key: value` scalars plus `|` / `>` blocks and indented continuation lines,
// which is all SKILL.md frontmatter uses in practice.
export function parseSkillMd(raw) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!m) return { meta: {}, body: raw.trim() };
  const meta = {};
  let key = null;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(line);
    if (kv) {
      key = kv[1];
      const v = kv[2].trim();
      meta[key] = /^[|>][+-]?$/.test(v) ? '' : v.replace(/^(["'])(.*)\1$/, '$2');
    } else if (key && /^\s+\S/.test(line)) {
      meta[key] = (meta[key] ? meta[key] + ' ' : '') + line.trim();
    }
  }
  return { meta, body: m[2].trim() };
}

// `<root>/<name>/SKILL.md`. statSync follows symlinks: skills installed by other tools are often linked in.
function scanRoot(root, source, extra = {}) {
  let names;
  try { names = fs.readdirSync(root); } catch (_) { return []; }
  const out = [];
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const file = path.join(root, name, 'SKILL.md');
    let raw;
    try { if (!fs.statSync(file).isFile()) continue; raw = fs.readFileSync(file, 'utf8'); } catch (_) { continue; }
    const { meta } = parseSkillMd(raw);
    out.push({
      id: file,
      name: meta.name || name,
      description: meta.description || '',
      source,
      dir: path.join(root, name),
      file,
      ...extra,
    });
  }
  return out;
}

// The Learning extension's library: a plugin hooked passes to its own sessions (extensions/learning), so it
// is not in installed_plugins.json. Same path rule as extensions/learning/server/library.js.
function learnedSkills() {
  if (!ctx.extensionActive('learning')) return [];
  const root = path.join(process.env.HOOKED_LEARNED_DIR || path.join(ctx.hookedDir, 'learned'), 'skills');
  return scanRoot(root, 'plugin', { plugin: 'hooked-learned', enabled: true })
    .map((s) => ({ ...s, name: `hooked-learned:${s.name}` }));
}

// `provider`: a provider id, 'all' (every enabled provider, each entry carrying its `provider`), or
// none (Claude Code, the historical answer). The folders come from each engine (`ctx.skillRoots`).
// `cwds`: the project directories whose project skills are listed too.
export function listSkills(cwds = [], provider = undefined) {
  const { roots, plugins } = ctx.skillRoots(provider, cwds);
  const all = roots.flatMap((r) => {
    const extra = { provider: r.provider };
    if (r.project) extra.project = r.project;
    if (r.plugin) Object.assign(extra, { plugin: r.plugin, enabled: r.enabled !== false });
    const found = scanRoot(r.root, r.source, extra);
    // Plugin skills are invoked as `<plugin>:<skill>`.
    return r.plugin ? found.map((s) => ({ ...s, name: `${r.plugin}:${s.name}` })) : found;
  });
  if (plugins) all.push(...learnedSkills());
  // A session opened in the home directory would list the user skills a second time as project ones.
  return [...new Map(all.reverse().map((s) => [s.id, s])).values()].reverse();
}

function listFiles(dir, rel = '', acc = []) {
  let entries;
  try { entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch (_) { return acc; }
  for (const e of entries) {
    if (acc.length >= MAX_FILES) break;
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const r = path.join(rel, e.name);
    if (e.isDirectory()) listFiles(dir, r, acc);
    else acc.push(r);
  }
  return acc;
}

// Only ids from the current listing resolve, so the endpoint never reads an arbitrary path.
export function readSkill(id, cwds = [], provider = undefined) {
  const skill = listSkills(cwds, provider).find((s) => s.id === id);
  if (!skill) return null;
  let raw = '';
  try { raw = fs.readFileSync(skill.file, 'utf8'); } catch (_) { /* vanished since the listing */ }
  const { meta, body } = parseSkillMd(raw);
  return { ...skill, meta, body, files: listFiles(skill.dir).filter((f) => f !== 'SKILL.md') };
}
