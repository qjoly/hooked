/*
 * Persistent hooked settings (server/settings.js) — sanitize round-trips through writeSettings /
 * readSettings on a throwaway HOOKED_DATA_DIR. Focus on quickLaunchProject: the default cwd used
 * when a session is launched without a folder (macOS Quick Action posting only a prompt).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = path.join(os.tmpdir(), 'hooked-settings-test-' + process.pid);
process.env.HOOKED_DATA_DIR = TMP;

let readSettings, writeSettings, sanitizeSettings, profileForDir;
beforeAll(async () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  ({ readSettings, writeSettings, sanitizeSettings, profileForDir } = await import('../server/settings.js'));
  // The keys of the bundled extensions (remoteControlProjects, digest…), as the registry hands them.
  const { registerBundledSettings, ON_AT_CAPTURE } = await import('./bundledSettings.mjs');
  await registerBundledSettings();
  writeSettings({ extensions: ON_AT_CAPTURE });
});

describe('quickLaunchProject', () => {
  it('defaults to empty (no default project)', () => {
    expect(readSettings().quickLaunchProject).toBe('');
  });

  it('keeps an absolute path', () => {
    const s = writeSettings({ quickLaunchProject: '/Users/x/proj' });
    expect(s.quickLaunchProject).toBe('/Users/x/proj');
    expect(readSettings().quickLaunchProject).toBe('/Users/x/proj');
  });

  it('rejects a relative path (falls back to empty)', () => {
    expect(writeSettings({ quickLaunchProject: 'relative/dir' }).quickLaunchProject).toBe('');
    expect(writeSettings({ quickLaunchProject: 42 }).quickLaunchProject).toBe('');
  });

  it('keeps the system prompt addition trimmed, bounded, and empty by default', () => {
    expect(readSettings().systemPromptAppend).toBe('');
    expect(writeSettings({ systemPromptAppend: '  Answer in French.\n' }).systemPromptAppend).toBe('Answer in French.');
    expect(writeSettings({ systemPromptAppend: 'x'.repeat(30_000) }).systemPromptAppend).toHaveLength(20_000);
    expect(writeSettings({ systemPromptAppend: 42 }).systemPromptAppend).toBe('');
  });

  it('resolves the default folder: setting, then HOOKED_WORKSPACE_DIR, then ~/hooked-workspace', async () => {
    const { workspaceDir } = await import('../server/settings.js');
    expect(workspaceDir({ quickLaunchProject: '/srv/proj' })).toBe('/srv/proj');
    process.env.HOOKED_WORKSPACE_DIR = '/home/hooked/work';
    expect(workspaceDir({ quickLaunchProject: '' })).toBe('/home/hooked/work');
    delete process.env.HOOKED_WORKSPACE_DIR;
    expect(workspaceDir({ quickLaunchProject: '' })).toBe(path.join(os.homedir(), 'hooked-workspace'));
  });
});

describe('remoteControlProjects', () => {
  it('defaults to an empty list', () => {
    expect(readSettings().remoteControlProjects).toEqual([]);
  });

  it('keeps absolute paths, deduped', () => {
    const s = writeSettings({ remoteControlProjects: ['/a/proj', '/b/proj', '/a/proj'] });
    expect(s.remoteControlProjects).toEqual(['/a/proj', '/b/proj']);
    expect(readSettings().remoteControlProjects).toEqual(['/a/proj', '/b/proj']);
  });

  it('drops relative paths and non-strings', () => {
    expect(writeSettings({ remoteControlProjects: ['rel/dir', 42, null, '/ok'] }).remoteControlProjects)
      .toEqual(['/ok']);
    expect(writeSettings({ remoteControlProjects: 'not-an-array' }).remoteControlProjects).toEqual([]);
  });

  it('caps the list at 32 entries', () => {
    const many = Array.from({ length: 40 }, (_, i) => `/p/${i}`);
    expect(writeSettings({ remoteControlProjects: many }).remoteControlProjects.length).toBe(32);
  });
});

describe('dirProfiles', () => {
  it('keeps absolute directories mapped to a profile id', () => {
    expect(readSettings().dirProfiles).toEqual({});
    const s = writeSettings({ dirProfiles: { '/r/lucca': 'lucca', 'rel': 'perso', '/r/bad': 'Bad Id', '/r/n': 42 } });
    expect(s.dirProfiles).toEqual({ '/r/lucca': 'lucca' });
    expect(writeSettings({ dirProfiles: ['/r'] }).dirProfiles).toEqual({});
  });
});

describe('profileForDir', () => {
  const map = { '/r/lucca': 'lucca', '/r/lucca/oss': 'perso', '/r/x/': 'x' };
  it('takes the deepest configured ancestor of the directory', () => {
    expect(profileForDir(map, '/r/lucca')).toBe('lucca');
    expect(profileForDir(map, '/r/lucca/api/src')).toBe('lucca');
    expect(profileForDir(map, '/r/lucca/oss/hooked')).toBe('perso');
    expect(profileForDir(map, '/r/x/y')).toBe('x');
  });
  it('matches whole path segments only', () => {
    expect(profileForDir(map, '/r/lucca-old')).toBe('');
    expect(profileForDir(map, '')).toBe('');
    expect(profileForDir(undefined, '/r/lucca')).toBe('');
  });
});

describe('favoriteProjects', () => {
  it('defaults to an empty list', () => {
    expect(readSettings().favoriteProjects).toEqual([]);
  });

  it('keeps absolute paths, deduped', () => {
    const s = writeSettings({ favoriteProjects: ['/a/proj', '/b/proj', '/a/proj'] });
    expect(s.favoriteProjects).toEqual(['/a/proj', '/b/proj']);
    expect(readSettings().favoriteProjects).toEqual(['/a/proj', '/b/proj']);
  });

  it('drops relative paths and non-strings', () => {
    expect(writeSettings({ favoriteProjects: ['rel/dir', 42, null, '/ok'] }).favoriteProjects)
      .toEqual(['/ok']);
    expect(writeSettings({ favoriteProjects: 'not-an-array' }).favoriteProjects).toEqual([]);
  });

  it('caps the list at 64 entries', () => {
    const many = Array.from({ length: 80 }, (_, i) => `/p/${i}`);
    expect(writeSettings({ favoriteProjects: many }).favoriteProjects.length).toBe(64);
  });
});

describe('digest', () => {
  it('defaults to { auto:true, hour:7, provider:"", model:"", instructions:"" }', () => {
    expect(readSettings().digest).toEqual({ auto: true, hour: 7, provider: '', model: '', instructions: '' });
  });

  it('persists auto/hour and a valid model alias', () => {
    const s = writeSettings({ digest: { auto: false, hour: 9, model: 'sonnet' } });
    expect(s.digest).toEqual({ auto: false, hour: 9, provider: '', model: 'sonnet', instructions: '' });
    expect(readSettings().digest).toEqual({ auto: false, hour: 9, provider: '', model: 'sonnet', instructions: '' });
  });

  it('persists a provider and one of its models (a pi provider/id)', () => {
    const s = writeSettings({ digest: { provider: 'claude-bridge', model: 'claude-bridge/claude-haiku-4-5' } });
    expect(s.digest).toMatchObject({ provider: 'claude-bridge', model: 'claude-bridge/claude-haiku-4-5' });
    expect(writeSettings({ digest: { provider: 'Bad Id!', model: '' } }).digest.provider).toBe('');
  });

  it('keeps custom instructions, trimmed and capped at 4000 characters', () => {
    expect(writeSettings({ digest: { instructions: '  Write in French.\n' } }).digest.instructions).toBe('Write in French.');
    expect(writeSettings({ digest: { instructions: 'x'.repeat(5000) } }).digest.instructions).toHaveLength(4000);
  });

  it('clamps an out-of-range hour and rejects a malformed model', () => {
    const s = writeSettings({ digest: { auto: true, hour: 99, model: 'bad model; rm -rf' } });
    expect(s.digest.hour).toBe(7);
    expect(s.digest.model).toBe('');
  });
});

describe('hiddenModels', () => {
  it('defaults to the old generations (a config predating the key inherits the default)', async () => {
    const { DEFAULT_HIDDEN_MODELS } = await import('../src/lib/models.js');
    expect(readSettings().hiddenModels).toEqual(DEFAULT_HIDDEN_MODELS);
  });

  it('persists an explicit list and keeps only concrete versions', () => {
    const s = writeSettings({ hiddenModels: ['claude-opus-4-0', 'opus', 'bogus', 42] });
    expect(s.hiddenModels).toEqual(['claude-opus-4-0']);
    expect(readSettings().hiddenModels).toEqual(['claude-opus-4-0']);
  });

  it('respects an explicit empty list (show everything) — absent !== empty', () => {
    expect(writeSettings({ hiddenModels: [] }).hiddenModels).toEqual([]);
    expect(readSettings().hiddenModels).toEqual([]);
  });

  it('dedupes and caps the list', () => {
    expect(writeSettings({ hiddenModels: ['claude-opus-4-0', 'claude-opus-4-0'] }).hiddenModels)
      .toEqual(['claude-opus-4-0']);
    expect(writeSettings({ hiddenModels: 'not-an-array' }).hiddenModels).toEqual([]);
  });
});

describe('hiddenPiModels', () => {
  it('starts empty (nothing hidden in the pi catalogue)', async () => {
    const { DEFAULT_HIDDEN_PI_MODELS } = await import('../src/lib/models.js');
    expect(DEFAULT_HIDDEN_PI_MODELS).toEqual([]);
    expect(readSettings().hiddenPiModels).toEqual(DEFAULT_HIDDEN_PI_MODELS);
  });

  it('persists the ids the pi catalogue produces', () => {
    const s = writeSettings({ hiddenPiModels: ['mistral-small-latest', 'zai-glm-5-3-flash'] });
    expect(s.hiddenPiModels).toEqual(['mistral-small-latest', 'zai-glm-5-3-flash']);
    expect(readSettings().hiddenPiModels).toEqual(['mistral-small-latest', 'zai-glm-5-3-flash']);
  });

  it('drops junk, dedupes, and respects an explicit empty list', () => {
    expect(writeSettings({ hiddenPiModels: ['devstral-2512', 'devstral-2512', '', 'two words', 42] }).hiddenPiModels)
      .toEqual(['devstral-2512']);
    expect(writeSettings({ hiddenPiModels: [] }).hiddenPiModels).toEqual([]);
    expect(writeSettings({ hiddenPiModels: 'not-an-array' }).hiddenPiModels).toEqual([]);
  });
});

describe('speechLang', () => {
  it("defaults to 'fr-FR'", () => {
    expect(readSettings().speechLang).toBe('fr-FR');
  });

  it('accepts a BCP-47 locale and round-trips it', () => {
    expect(writeSettings({ speechLang: 'en-GB' }).speechLang).toBe('en-GB');
    expect(readSettings().speechLang).toBe('en-GB');
  });

  it('falls back to the default on a malformed value', () => {
    expect(writeSettings({ speechLang: 'not a locale' }).speechLang).toBe('fr-FR');
    expect(writeSettings({ speechLang: 42 }).speechLang).toBe('fr-FR');
  });
});

describe('speechEnabled', () => {
  it('defaults to true (a config predating this key keeps dictation on)', () => {
    expect(readSettings().speechEnabled).toBe(true);
  });

  it('round-trips false', () => {
    expect(writeSettings({ speechEnabled: false }).speechEnabled).toBe(false);
    expect(readSettings().speechEnabled).toBe(false);
  });

  it('coerces a truthy/falsy value to a strict boolean', () => {
    expect(writeSettings({ speechEnabled: 0 }).speechEnabled).toBe(false);
    expect(writeSettings({ speechEnabled: 'yes' }).speechEnabled).toBe(true);
  });
});

describe('navTabs', () => {
  it('drops the former Search tab: an old settings file must not keep pointing at it', () => {
    expect(writeSettings({ navTabs: ['sessions', 'search', 'stats'] }).navTabs).toEqual(['sessions', 'stats']);
    expect(writeSettings({ defaultPage: 'search' }).defaultPage).toBe('deck');
  });
});

describe('promptLibrary', () => {
  it('defaults to an empty list', () => {
    expect(readSettings().promptLibrary).toEqual([]);
  });

  it('keeps named prompts and drops blank or malformed entries', () => {
    const s = writeSettings({ promptLibrary: [
      { name: ' Review ', text: 'Review the diff' },
      { name: '', text: 'no name' },
      { name: 'empty', text: '  ' },
      'junk',
    ] });
    expect(s.promptLibrary).toEqual([{ name: 'Review', text: 'Review the diff' }]);
    expect(readSettings().promptLibrary).toEqual(s.promptLibrary);
  });
});

describe('autoCompact', () => {
  it('is off by default, 100k-token threshold', () => {
    expect(readSettings().autoCompact).toEqual({ enabled: false, minContextK: 100 });
  });

  it('persists enabled and the threshold', () => {
    expect(writeSettings({ autoCompact: { enabled: true, minContextK: 200 } }).autoCompact).toEqual({ enabled: true, minContextK: 200 });
    expect(readSettings().autoCompact).toEqual({ enabled: true, minContextK: 200 });
  });

  it('falls back on the default threshold when it is not a sane integer', () => {
    expect(writeSettings({ autoCompact: { enabled: true, minContextK: -5 } }).autoCompact.minContextK).toBe(100);
    expect(writeSettings({ autoCompact: { enabled: true, minContextK: '50' } }).autoCompact.minContextK).toBe(100);
    expect(writeSettings({ autoCompact: 'on' }).autoCompact).toEqual({ enabled: false, minContextK: 100 });
  });
});

describe('sidebarCache', () => {
  it('defaults to a badge beside the elapsed time, shown for the last 15 minutes', () => {
    expect(readSettings().sidebarCache).toEqual({ display: 'badge', windowMin: 15 });
  });

  it("round-trips 'replace' and 'always' (0)", () => {
    expect(writeSettings({ sidebarCache: { display: 'replace', windowMin: 0 } }).sidebarCache).toEqual({ display: 'replace', windowMin: 0 });
    expect(readSettings().sidebarCache).toEqual({ display: 'replace', windowMin: 0 });
  });

  it('falls back to the defaults on invalid values', () => {
    expect(writeSettings({ sidebarCache: { display: 'both', windowMin: 90 } }).sidebarCache).toEqual({ display: 'badge', windowMin: 15 });
    expect(writeSettings({ sidebarCache: { display: 'badge', windowMin: '5' } }).sidebarCache.windowMin).toBe(15);
    expect(writeSettings({ sidebarCache: 'badge' }).sidebarCache).toEqual({ display: 'badge', windowMin: 15 });
  });
});

describe('featureFlags', () => {
  it('defaults every flag to off', () => {
    expect(readSettings().featureFlags).toEqual({ dockActions: false, multiMachineDrive: false, accessControl: false, proxyAuth: false, showPanels: false });
  });

  it('round-trips a flag switched on', () => {
    expect(writeSettings({ featureFlags: { dockActions: true } }).featureFlags).toEqual({ dockActions: true, multiMachineDrive: false, accessControl: false, proxyAuth: false, showPanels: false });
    expect(readSettings().featureFlags).toEqual({ dockActions: true, multiMachineDrive: false, accessControl: false, proxyAuth: false, showPanels: false });
  });

  it('drops unknown flags and treats anything but true as off', () => {
    expect(writeSettings({ featureFlags: { dockActions: 'yes', bogus: true } }).featureFlags).toEqual({ dockActions: false, multiMachineDrive: false, accessControl: false, proxyAuth: false, showPanels: false });
    expect(writeSettings({ featureFlags: 'on' }).featureFlags).toEqual({ dockActions: false, multiMachineDrive: false, accessControl: false, proxyAuth: false, showPanels: false });
  });
});

describe('Learning: from feature flag to extension switch', () => {
  const learning = (raw) => sanitizeSettings(raw).extensions.learning;

  it('stays off by default, as its flag was', () => {
    expect(learning({})).toBeUndefined();
    expect(learning({ featureFlags: { learning: false } })).toBeUndefined();
  });

  it('carries a flag left on over to the extension switch', () => {
    expect(learning({ featureFlags: { learning: true } })).toBe(true);
    expect(learning({ featureFlags: { learning: true }, modules: { learning: true } })).toBe(true);
  });

  it('keeps it off when the old Modules switch had turned it off', () => {
    expect(learning({ featureFlags: { learning: true }, modules: { learning: false } })).toBe(false);
  });

  it('does not let the old "on unless false" modules mirror turn it on without the flag', () => {
    expect(learning({ modules: { learning: true } })).toBe(false);
  });

  it('lets the extension switch win once set, and drops the flag', () => {
    expect(learning({ featureFlags: { learning: true }, extensions: { learning: false } })).toBe(false);
    expect(learning({ modules: { learning: true }, extensions: { learning: true } })).toBe(true);
    expect(sanitizeSettings({ featureFlags: { learning: true } }).featureFlags).not.toHaveProperty('learning');
  });

  it('survives a write that no longer carries the flag', () => {
    writeSettings({ featureFlags: { learning: true }, extensions: {} });
    expect(readSettings().extensions.learning).toBe(true);
    expect(writeSettings({ featureFlags: { dockActions: true } }).extensions.learning).toBe(true);
    writeSettings({ extensions: { learning: false } });
  });
});

describe('sessionSchedules', () => {
  it('is on by default and ignores a legacy feature flag', () => {
    expect(readSettings().sessionSchedules).toBe(true);
    expect(writeSettings({ featureFlags: { sessionSchedules: false } }).sessionSchedules).toBe(true);
  });

  it('can be switched off', () => {
    expect(writeSettings({ sessionSchedules: false }).sessionSchedules).toBe(false);
    expect(readSettings().sessionSchedules).toBe(false);
  });
});

describe('showPanels feature flag', () => {
  it('turns on alone', () => {
    expect(writeSettings({ featureFlags: { showPanels: true } }).featureFlags).toEqual({ dockActions: false, multiMachineDrive: false, accessControl: false, proxyAuth: false, showPanels: true });
    expect(writeSettings({ featureFlags: { showPanels: false } }).featureFlags.showPanels).toBe(false);
  });
});

describe('worktrees.cleanup', () => {
  it('is off by default', () => {
    expect(readSettings().worktrees.cleanup).toEqual({ onArchive: false, inactiveDays: 0 });
  });

  it('keeps valid rules and drops bad day counts', () => {
    expect(writeSettings({ worktrees: { cleanup: { onArchive: true, inactiveDays: 14 } } }).worktrees.cleanup).toEqual({ onArchive: true, inactiveDays: 14 });
    expect(writeSettings({ worktrees: { cleanup: { inactiveDays: -3 } } }).worktrees.cleanup).toEqual({ onArchive: false, inactiveDays: 0 });
    expect(writeSettings({ worktrees: { cleanup: { inactiveDays: 1.5 } } }).worktrees.cleanup.inactiveDays).toBe(0);
  });
});

describe('autoPullProjects', () => {
  it('is off by default and stores a boolean', () => {
    expect(readSettings().autoPullProjects).toBe(false);
    expect(writeSettings({ autoPullProjects: 'yes' }).autoPullProjects).toBe(true);
  });
});
