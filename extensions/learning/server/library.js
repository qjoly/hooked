/*
 * The learned library: a local Claude Code plugin (`hooked-learned`) that only hooked's sessions
 * load. Skills live in skills/<name>/SKILL.md, archived ones in .archive/ (out of the plugin's
 * reach), and every write goes to ledger.jsonl with the previous content, for revert.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseSkillMd } from '../lib/skillMd.js';
import { NAME_RE, renderSkillMd } from '../lib/learning.js';

export const PLUGIN_NAME = 'hooked-learned';

// hooked's data folder, from ctx (set by the lifecycle's start).
let hookedDir = null;
export function useLibraryDir(dir) { hookedDir = dir; }
const MAX_REVIEWS = 200;

export const libDir = () => process.env.HOOKED_LEARNED_DIR || path.join(hookedDir, 'learned');
const skillsDir = () => path.join(libDir(), 'skills');
const archiveDir = () => path.join(libDir(), '.archive');
const stateFile = () => path.join(libDir(), 'state.json');
const ledgerFile = () => path.join(libDir(), 'ledger.jsonl');
const reviewsFile = () => path.join(libDir(), 'reviews.jsonl');

export function ensureLibrary() {
  fs.mkdirSync(skillsDir(), { recursive: true });
  const manifest = path.join(libDir(), '.claude-plugin', 'plugin.json');
  if (!fs.existsSync(manifest)) {
    fs.mkdirSync(path.dirname(manifest), { recursive: true });
    fs.writeFileSync(manifest, JSON.stringify({
      name: PLUGIN_NAME,
      version: '0.1.0',
      description: 'Skills hooked sessions learned from their own conversations.',
    }, null, 2) + '\n');
  }
  return libDir();
}

function checkName(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw Object.assign(new Error('invalid skill name'), { code: 400 });
}

const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (_) { return null; } };

function readState() {
  try { const s = JSON.parse(fs.readFileSync(stateFile(), 'utf8')); return { locked: Array.isArray(s.locked) ? s.locked : [] }; }
  catch (_) { return { locked: [] }; }
}
function writeState(s) {
  ensureLibrary();
  fs.writeFileSync(stateFile(), JSON.stringify(s, null, 2) + '\n');
}

function scan(root, archived, locked) {
  let names = [];
  try { names = fs.readdirSync(root); } catch (_) { return []; }
  return names.filter((n) => NAME_RE.test(n)).flatMap((name) => {
    const file = path.join(root, name, 'SKILL.md');
    const raw = readText(file);
    if (raw == null) return [];
    const { meta } = parseSkillMd(raw);
    const st = fs.statSync(file);
    return [{ name, description: meta.description || '', path: file, archived, locked: locked.includes(name), updatedAt: st.mtime.toISOString(), size: st.size }];
  });
}

export function listLearned() {
  const { locked } = readState();
  return {
    skills: scan(skillsDir(), false, locked).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    archived: scan(archiveDir(), true, locked).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    locked,
  };
}

export function readLearned(name) {
  checkName(name);
  const raw = readText(path.join(skillsDir(), name, 'SKILL.md')) ?? readText(path.join(archiveDir(), name, 'SKILL.md'));
  if (raw == null) return null;
  return { name, raw, history: ledger().filter((e) => e.name === name).reverse() };
}

function ledger() {
  const raw = readText(ledgerFile());
  if (!raw) return [];
  return raw.split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch (_) { return []; } });
}

function record(entry) {
  ensureLibrary();
  const e = { id: crypto.randomBytes(6).toString('hex'), ts: new Date().toISOString(), ...entry };
  fs.appendFileSync(ledgerFile(), JSON.stringify(e) + '\n');
  return e;
}

function writeSkill(name, content) {
  const file = path.join(skillsDir(), name, 'SKILL.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

// Writes a review's validated actions. Locks are checked again here: one may have been set while
// the review ran.
export function applyActions(actions, { session = null, review = null } = {}) {
  ensureLibrary();
  const { locked } = readState();
  const done = [];
  for (const a of actions) {
    if (locked.includes(a.name)) continue;
    const file = path.join(skillsDir(), a.name, 'SKILL.md');
    const before = readText(file);
    if (a.op === 'create' && before != null) continue;
    if (a.op === 'update' && before == null) continue;
    const after = renderSkillMd(a);
    writeSkill(a.name, after);
    done.push(record({ op: a.op, name: a.name, session, review, reason: a.reason || null, before, after }));
  }
  return done.map(({ id, op, name, reason }) => ({ id, op, name, reason }));
}

function move(name, from, to, op) {
  checkName(name);
  const src = path.join(from, name);
  const dst = path.join(to, name);
  if (!fs.existsSync(src)) throw Object.assign(new Error('no such skill'), { code: 400 });
  if (fs.existsSync(dst)) throw Object.assign(new Error(`a skill named ${name} is already there`), { code: 400 });
  fs.mkdirSync(to, { recursive: true });
  fs.renameSync(src, dst);
  record({ op, name });
}

export const archiveSkill = (name) => move(name, skillsDir(), archiveDir(), 'archive');
export const restoreSkill = (name) => move(name, archiveDir(), skillsDir(), 'restore');

export function deleteArchived(name) {
  checkName(name);
  const dir = path.join(archiveDir(), name);
  if (!fs.existsSync(dir)) throw Object.assign(new Error('only an archived skill can be deleted'), { code: 400 });
  fs.rmSync(dir, { recursive: true, force: true });
  record({ op: 'delete', name });
}

export function setLocked(name, on) {
  checkName(name);
  const s = readState();
  s.locked = on ? [...new Set([...s.locked, name])] : s.locked.filter((n) => n !== name);
  writeState(s);
}

// Puts back the content a ledger entry replaced (a create is undone by archiving).
export function revertEntry(entryId) {
  const e = ledger().find((x) => x.id === entryId);
  if (!e || (e.op !== 'create' && e.op !== 'update' && e.op !== 'revert')) throw Object.assign(new Error('nothing to revert'), { code: 400 });
  const file = path.join(skillsDir(), e.name, 'SKILL.md');
  if (!fs.existsSync(file)) throw Object.assign(new Error('the skill is not active'), { code: 400 });
  if (e.before == null) return archiveSkill(e.name);
  const current = readText(file);
  writeSkill(e.name, e.before);
  record({ op: 'revert', name: e.name, of: e.id, before: current, after: e.before });
}

export function addReview(r) {
  ensureLibrary();
  const lines = (readText(reviewsFile()) || '').split('\n').filter(Boolean);
  lines.push(JSON.stringify(r));
  fs.writeFileSync(reviewsFile(), lines.slice(-MAX_REVIEWS).join('\n') + '\n');
}

export function listReviews(limit = 50) {
  const raw = readText(reviewsFile());
  if (!raw) return [];
  return raw.split('\n').filter(Boolean).slice(-limit).reverse()
    .flatMap((l) => { try { return [JSON.parse(l)]; } catch (_) { return []; } });
}
