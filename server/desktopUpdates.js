// Desktop builds held by the service, for the desktop app to update itself from.
//
// A build lives in `<data dir>/desktop-builds/<platform>/` (`HOOKED_DESKTOP_BUILDS_DIR` moves it):
//   hooked-rune.exe         the binary (Windows)
//   manifest.json           { commit, builtAt (unix seconds of the commit), date }
//   hooked-rune.exe.sha256  optional: its SHA-256, as `sha256sum` writes it
// `mise run desktop-windows-publish` writes all three. Nothing is served for a platform that has no
// manifest and binary, and the checksum is only passed on when its file is there.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PLATFORM = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const BINARIES = { 'windows-x64': 'hooked-rune.exe' };

export function desktopBuildsDir() {
  return (
    process.env.HOOKED_DESKTOP_BUILDS_DIR ||
    path.join(process.env.HOOKED_DATA_DIR || path.join(os.homedir(), '.claude', 'hooked'), 'desktop-builds')
  );
}

function platformFiles(platform) {
  if (typeof platform !== 'string' || !PLATFORM.test(platform) || !BINARIES[platform]) return null;
  const dir = path.join(desktopBuildsDir(), platform);
  const binary = path.join(dir, BINARIES[platform]);
  return { dir, name: BINARIES[platform], binary, sha256: binary + '.sha256', manifest: path.join(dir, 'manifest.json') };
}

const readText = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

/** The SHA-256 a `.sha256` file holds: the first 64-hex-digit word, lowercased. Null for anything else. */
export function parseSha256(text) {
  const m = /(?:^|\s)([0-9a-fA-F]{64})(?:\s|$)/.exec(text || '');
  return m ? m[1].toLowerCase() : null;
}

/**
 * What the service holds for a platform: { platform, commit, builtAt, date, size, file, sha256|null },
 * or null when there is no build to offer (unknown platform, no manifest, no binary).
 */
export function desktopLatest(platform) {
  const f = platformFiles(platform);
  if (!f) return null;
  let manifest;
  try {
    manifest = JSON.parse(readText(f.manifest) || '');
  } catch {
    return null;
  }
  const builtAt = Number(manifest && manifest.builtAt);
  if (!manifest || typeof manifest.commit !== 'string' || !manifest.commit || !Number.isFinite(builtAt)) return null;
  let size;
  try {
    const st = fs.statSync(f.binary);
    if (!st.isFile()) return null;
    size = st.size;
  } catch {
    return null;
  }
  return {
    platform,
    commit: manifest.commit,
    builtAt,
    date: typeof manifest.date === 'string' ? manifest.date : '',
    size,
    file: f.name,
    sha256: parseSha256(readText(f.sha256)),
  };
}

/** The file to send for `part` ('binary' | 'sha256') of a platform: { path, name, size }, or null. */
export function desktopFile(platform, part) {
  const f = platformFiles(platform);
  if (!f || !desktopLatest(platform)) return null;
  const file = part === 'sha256' ? f.sha256 : part === 'binary' || part == null ? f.binary : null;
  if (!file) return null;
  try {
    const st = fs.statSync(file);
    return st.isFile() ? { path: file, name: path.basename(file), size: st.size } : null;
  } catch {
    return null;
  }
}
