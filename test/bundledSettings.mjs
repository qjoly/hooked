// What the extension registry does for settings at load, without loading the extensions: every
// bundled extension's settings.json (and default-nav page) handed to server/settings.js. For tests
// of the settings alone; they must import server/settings.js after HOOKED_DATA_DIR is set.
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..', 'extensions');

export async function registerBundledSettings() {
  const { registerExtensionSettings } = await import('../server/settings.js');
  const { settingsSchemaError } = await import('../server/settingsSchema.js');
  const ids = fs.readdirSync(ROOT).filter((id) => fs.existsSync(path.join(ROOT, id, 'extension.json'))).sort();
  for (const id of ids) {
    const m = JSON.parse(fs.readFileSync(path.join(ROOT, id, 'extension.json'), 'utf8'));
    const file = path.join(ROOT, id, 'settings.json');
    const spec = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    const err = settingsSchemaError(spec) || registerExtensionSettings(id, {
      on: m.default, spec, nav: m.page?.defaultNav ? { key: m.page.key, order: m.page.order ?? 1000 } : null,
    });
    if (err) throw new Error(`${id}: ${err}`);
  }
  return ids;
}

// Extensions that were on by default when the settings and tools fixtures were captured, and are
// off by default since. Tests that replay those fixtures switch them on, as they were then.
export const ON_AT_CAPTURE = Object.freeze({
  artifacts: true, digest: true, flows: true, github: true, grafana: true, incidents: true, 'pr-gate': true,
});
