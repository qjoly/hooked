import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listSkills, useSkillsContext } from '../server/skills.js';

const LIB = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-learned-'));
process.env.HOOKED_LEARNED_DIR = LIB;
let learningOn = true;
useSkillsContext({
  home: os.homedir(), hookedDir: os.tmpdir(), piAgentDir: path.join(os.homedir(), '.pi', 'agent'),
  engineOf: () => null, extensionActive: (id) => id === 'learning' && learningOn,
});
afterAll(() => fs.rmSync(LIB, { recursive: true, force: true }));

describe('learned skills in the Skills listing', () => {
  fs.mkdirSync(path.join(LIB, 'skills', 'git-commits'), { recursive: true });
  fs.writeFileSync(path.join(LIB, 'skills', 'git-commits', 'SKILL.md'), '---\nname: git-commits\ndescription: "How commits go."\n---\n\nSign them.\n');

  it('lists the library as the hooked-learned plugin while the Learning extension is active', () => {
    const s = listSkills().find((x) => x.plugin === 'hooked-learned');
    expect(s).toMatchObject({ name: 'hooked-learned:git-commits', description: 'How commits go.', source: 'plugin', enabled: true });
  });

  it('hides it when the extension is off', () => {
    learningOn = false;
    expect(listSkills().some((x) => x.plugin === 'hooked-learned')).toBe(false);
    learningOn = true;
  });
});
