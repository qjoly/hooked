/*
 * The declarative schema of an extension's `settings.json` (docs/extensions.md, "Settings"): the keys
 * an extension adds to hooked's settings, each with its default and its validation. Pure: the core
 * builds the defaults and the validation of the enabled extensions from it (server/settings.js).
 *
 * Two readings of one entry:
 * - `resolveSetting` is what sanitize does: a value that does not pass becomes the default, an
 *   invalid item of a list is dropped. It never fails.
 * - `checkSetting` is what a form does: the same rules, strict, with a message for the user.
 */
import { isValidModelArg } from './config.js';

const TYPES = ['bool', 'integer', 'number', 'string', 'select', 'list', 'tuple', 'object'];
// Generic named formats: a rule a regular expression cannot say, implemented once by the core.
const FORMATS = { model: isValidModelArg };
// A key is a settings path: `name`, or `parent.name` inside an object (the core's or the extension's).
const KEY = /^[A-Za-z][\w-]*(\.[A-Za-z][\w-]*)?$/;
// The types the automatic form (web, desktop) renders, as it names them.
const FORM_TYPES = { bool: 'bool', integer: 'number', number: 'number', string: 'string', select: 'select', list: 'list' };

const isObject = (v) => !!v && typeof v === 'object';
const clone = (v) => (v === undefined ? v : structuredClone(v));
const optionValues = (e) => e.options.map((o) => (isObject(o) ? o.value : o));

// → { ok: true, value } | { ok: false, error }. `strict` is the form's reading: no coercion.
function parse(e, v, strict) {
  const bad = (error) => ({ ok: false, error });
  switch (e.type) {
    case 'bool':
      if (typeof v === 'boolean') return { ok: true, value: v };
      if (strict || e.strict || v === undefined) return bad('must be true or false');
      return { ok: true, value: !!v };
    case 'integer':
    case 'number': {
      if (e.type === 'integer' ? !Number.isInteger(v) : !(typeof v === 'number' && Number.isFinite(v))) {
        return bad(e.type === 'integer' ? 'must be a whole number' : 'must be a number');
      }
      if (e.min != null && v < e.min) return bad(`must be at least ${e.min}`);
      if (e.max != null && v > e.max) return bad(`must be at most ${e.max}`);
      return { ok: true, value: e.clampMax != null && v > e.clampMax ? e.clampMax : v };
    }
    case 'string': {
      if (typeof v !== 'string') return bad('must be text');
      const s = e.trim ? v.trim() : v;
      if (s === '' && e.allowEmpty) return { ok: true, value: s };
      if (e.notBlank && !s.trim()) return bad('must not be empty');
      if (e.pattern != null && !new RegExp(e.pattern).test(s)) return bad(e.patternHint || 'has the wrong format');
      if (e.format && !FORMATS[e.format](s)) return bad(`must be a valid ${e.format}`);
      return { ok: true, value: e.maxLength != null ? s.slice(0, e.maxLength) : s };
    }
    case 'select':
      return optionValues(e).includes(v) ? { ok: true, value: v } : bad('not one of the options');
    case 'list': {
      if (!Array.isArray(v)) return bad('must be a list');
      let items = [];
      for (const x of v) {
        const r = parse(e.items, x, strict);
        if (r.ok) items.push(r.value);
        else if (strict) return bad(`an item ${r.error}`);
      }
      if (e.dedupe) items = [...new Set(items)];
      if (e.sort) items.sort((a, b) => (typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b))));
      if (e.maxItems != null) items = items.slice(0, e.maxItems);
      if (e.nonEmpty && !items.length) return bad('must not be empty');
      return { ok: true, value: items };
    }
    case 'tuple': {
      if (!Array.isArray(v)) return bad('must be a list');
      const out = [];
      for (let i = 0; i < e.items.length; i++) {
        const r = parse(e.items[i], v[i], strict);
        if (!r.ok) return bad(`item ${i + 1} ${r.error}`);
        out.push(r.value);
      }
      if (e.increasing && out.some((x, i) => i > 0 && !(out[i - 1] < x))) return bad('must be in increasing order');
      return { ok: true, value: out };
    }
    case 'object': {
      if (strict && !(isObject(v) && !Array.isArray(v))) return bad('must be an object');
      const o = isObject(v) ? v : {};
      const out = {};
      for (const [k, p] of Object.entries(e.properties)) {
        const r = parse(p, o[k], strict);
        if (r.ok) out[k] = r.value;
        else if (p.required || strict) return bad(`${k} ${r.error}`);
        else out[k] = defaultOf(p);
      }
      return { ok: true, value: out };
    }
    default:
      return bad('unknown type');
  }
}

function defaultOf(e) {
  if (e.default !== undefined) return clone(e.default);
  if (e.type === 'object') return Object.fromEntries(Object.entries(e.properties).map(([k, p]) => [k, defaultOf(p)]));
  if (e.type === 'list') return [];
  return undefined;
}

// sanitize's reading: always a value.
function resolveSetting(e, v) {
  const r = parse(e, v, false);
  return r.ok ? r.value : defaultOf(e);
}

// The form's reading: null when `v` is valid as it is, else the message.
function checkSetting(e, v) {
  const r = parse(e, v, true);
  return r.ok ? null : r.error;
}

// ── Validation of the schema itself ─────────────────────────────────────────────────────────────

function entryError(e, where, top) {
  if (!isObject(e) || Array.isArray(e)) return `${where}: not an object`;
  if (!TYPES.includes(e.type)) return `${where}: type must be one of ${TYPES.join(', ')}`;
  for (const k of ['min', 'max', 'clampMax', 'maxLength', 'maxItems']) {
    if (e[k] != null && typeof e[k] !== 'number') return `${where}: ${k} must be a number`;
  }
  if (e.pattern != null) {
    try { new RegExp(e.pattern); } catch (_) { return `${where}: pattern is not a regular expression`; }
  }
  if (e.format != null && !(e.format in FORMATS)) return `${where}: format must be one of ${Object.keys(FORMATS).join(', ')}`;
  if (e.type === 'select') {
    if (!Array.isArray(e.options) || !e.options.length) return `${where}: select needs options`;
    if (!optionValues(e).every((x) => typeof x === 'string')) return `${where}: select options need text values`;
  }
  if (e.type === 'list') {
    const err = entryError(e.items, where + '.items', false);
    if (err) return err;
  }
  if (e.type === 'tuple') {
    if (!Array.isArray(e.items) || !e.items.length) return `${where}: tuple needs items`;
    for (let i = 0; i < e.items.length; i++) { const err = entryError(e.items[i], `${where}.items[${i}]`, false); if (err) return err; }
  }
  if (e.type === 'object') {
    if (!isObject(e.properties) || Array.isArray(e.properties)) return `${where}: object needs properties`;
    for (const [k, p] of Object.entries(e.properties)) { const err = entryError(p, `${where}.${k}`, false); if (err) return err; }
  }
  if (e.label != null && typeof e.label !== 'string') return `${where}: label must be text`;
  if (e.label != null && !FORM_TYPES[e.type]) return `${where}: a ${e.type} has no automatic form, drop its label`;
  if (e.label != null && e.type === 'list' && e.items.type !== 'string') return `${where}: the form of a list edits text items only`;
  if (top) {
    const d = defaultOf(e);
    if (d === undefined) return `${where}: default missing`;
    const err = checkSetting(e, d);
    if (err) return `${where}: default ${err}`;
  }
  return null;
}

// An extension's settings.json → the first error, or null.
function settingsSchemaError(spec) {
  if (!isObject(spec) || Array.isArray(spec)) return 'settings.json is not an object';
  for (const [key, e] of Object.entries(spec)) {
    if (!KEY.test(key)) return `settings.json: "${key}" is not a setting key (name or parent.name)`;
    const err = entryError(e, `settings.json "${key}"`, true);
    if (err) return err;
  }
  return null;
}

// The entries the automatic form renders (those with a label), in the shape it has always read.
function formEntries(spec) {
  return Object.entries(spec || {}).filter(([, e]) => typeof e.label === 'string').map(([key, e]) => {
    const out = { key, type: FORM_TYPES[e.type], label: e.label, default: defaultOf(e) };
    for (const k of ['min', 'max', 'placeholder', 'hint']) if (e[k] != null) out[k] = e[k];
    if (e.type === 'select') out.options = e.options.map((o) => (isObject(o) ? { value: o.value, label: o.label ?? o.value } : { value: o, label: o }));
    return out;
  });
}

export { resolveSetting, checkSetting, defaultOf, settingsSchemaError, formEntries };
