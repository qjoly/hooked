// The chart's config init container (templates/config.yaml): merges the chart's `settings` into
// hooked's settings.json and sets the owner's password from HOOKED_PASSWORD. Standalone (the image
// does not ship server/): the formats are server/settings.js's and server/auth.js's.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const dir = process.env.HOOKED_DATA_DIR || path.join(process.env.HOME || '/home/hooked', '.claude', 'hooked');
const plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const read = (file) => {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return plain(v) ? v : {};
  } catch (_) {
    return {};
  }
};
const merge = (a, b) => {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = plain(v) && plain(out[k]) ? merge(out[k], v) : v;
  return out;
};
const write = (file, data, mode) => {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
};

fs.mkdirSync(dir, { recursive: true });

const patch = read(path.join(__dirname, 'settings.json'));
if (Object.keys(patch).length) {
  const file = path.join(dir, 'settings.json');
  write(file, merge(read(file), patch), 0o644);
  console.log(`[hooked] settings: ${Object.keys(patch).join(', ')}`);
}

const password = process.env.HOOKED_PASSWORD;
if (password) {
  if (password.length < 8 || password.length > 1024) {
    console.error('[hooked] the password needs 8 to 1024 characters');
    process.exit(1);
  }
  const file = path.join(dir, 'auth.json');
  const store = read(file);
  const rec = store.password;
  let same = false;
  if (plain(rec) && rec.algo === 'scrypt') {
    try {
      const expected = Buffer.from(rec.hash, 'base64');
      const key = crypto.scryptSync(password, Buffer.from(rec.salt, 'base64'), expected.length, { N: rec.N, r: rec.r, p: rec.p, maxmem: 256 * 1024 * 1024 });
      same = key.length === expected.length && crypto.timingSafeEqual(key, expected);
    } catch (_) {}
  }
  if (!same) {
    const N = 16384, r = 8, p = 1;
    const salt = crypto.randomBytes(16);
    const hash = crypto.scryptSync(password, salt, 64, { N, r, p });
    // A new password signs every browser out (server/auth.js: setPassword).
    write(file, {
      version: 1, tokens: [], ...store,
      password: { algo: 'scrypt', N, r, p, salt: salt.toString('base64'), hash: hash.toString('base64') },
      sessions: [],
    }, 0o600);
    console.log('[hooked] password set');
  }
}
