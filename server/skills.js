/*
 * Skills explorer: every SKILL.md Claude Code can load, with its source (user, project, plugin).
 * Read straight from disk; the bundled skills (/simplify, /loop…) live in the binary and are not listed.
 */
import { engineOf } from './providers.js';
import fs from 'node:fs';
import path from 'node:path';
import { HOME, PI_AGENT_DIR, HOOKED_DIR } from './config.js';
import { extensionEnabled } from './extensions.js';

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

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

function pluginSkills() {
  const installed = readJson(path.join(HOME, '.claude', 'plugins', 'installed_plugins.json'));
  const enabled = (readJson(path.join(HOME, '.claude', 'settings.json')) || {}).enabledPlugins || {};
  const out = [];
  for (const [key, insts] of Object.entries((installed && installed.plugins) || {})) {
    const plugin = key.split('@')[0];
    for (const inst of insts || []) {
      if (!inst.installPath) continue;
      // Plugin skills are invoked as `<plugin>:<skill>`.
      for (const s of scanRoot(path.join(inst.installPath, 'skills'), 'plugin', { plugin, enabled: enabled[key] !== false })) {
        out.push({ ...s, name: `${plugin}:${s.name}` });
      }
    }
  }
  return out;
}

// The Learning extension's library: a plugin hooked passes to its own sessions (extensions/learning), so it
// is not in installed_plugins.json. Same path rule as extensions/learning/server/library.js.
function learnedSkills() {
  if (!extensionEnabled('learning')) return [];
  const root = path.join(process.env.HOOKED_LEARNED_DIR || path.join(HOOKED_DIR, 'learned'), 'skills');
  return scanRoot(root, 'plugin', { plugin: 'hooked-learned', enabled: true })
    .map((s) => ({ ...s, name: `hooked-learned:${s.name}` }));
}

// Racines skills de Mistral Pi (cf. piCommands.js + GLOBAL_SKILLS_DIR côté Pi) :
// <cwd>/.pi/skills, <cwd>/.agents/skills, ~/.pi/skills, ~/.agents/skills.
function piSkillRoots(cwds) {
  const projects = [...new Set(cwds)].filter((c) => typeof c === 'string' && path.isAbsolute(c)).slice(0, 100);
  const roots = [];
  for (const cwd of projects) {
    roots.push([path.join(cwd, '.pi', 'skills'), 'project', { project: cwd }]);
    roots.push([path.join(cwd, '.agents', 'skills'), 'project', { project: cwd }]);
  }
  roots.push([path.join(PI_AGENT_DIR, 'skills'), 'user', {}]);
  roots.push([path.join(HOME, '.agents', 'skills'), 'user', {}]);
  return roots;
}

function listPiSkills(cwds = []) {
  const all = piSkillRoots(cwds).flatMap(([root, source, extra]) =>
    scanRoot(root, source, { ...extra, provider: 'pi' }));
  return [...new Map(all.reverse().map((s) => [s.id, s])).values()].reverse();
}

// `cwds`: the project directories whose `.claude/skills` should be listed too.
// `provider`: 'claude' (défaut, non-régression), 'pi', ou 'all' → les deux providers,
// chaque entrée porte alors son champ `provider`.
function skillsKindOf(providerId) {
  const e = engineOf(providerId);
  return e ? e.skillsKind || null : null;
}

export function listSkills(cwds = [], provider = undefined) {
  // A provider id (custom pi-based provider, ACP agent…) reads the skills of its engine's flavour.
  if (provider && provider !== 'all' && provider !== 'claude' && provider !== 'pi') {
    const kind = skillsKindOf(provider);
    if (kind === 'pi') return listPiSkills(cwds);
    if (kind !== 'claude') return [];
  }
  if (provider === 'pi') return listPiSkills(cwds);
  const projects = [...new Set(cwds)].filter((c) => typeof c === 'string' && path.isAbsolute(c)).slice(0, 100);
  const claude = [
    ...scanRoot(path.join(HOME, '.claude', 'skills'), 'user', { provider: 'claude' }),
    ...projects.flatMap((cwd) => scanRoot(path.join(cwd, '.claude', 'skills'), 'project', { project: cwd, provider: 'claude' })),
    ...pluginSkills(),
    ...learnedSkills(),
  ];
  const all = provider === 'all' ? [...claude, ...listPiSkills(cwds)] : claude;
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
