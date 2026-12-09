/*
 * The Claude engine as a regular engine (server/engines/claude.js): a driver like the others, its
 * validators, options, fork and the hooks the routes dispatch on instead of testing its id.
 */
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getEngine, listEngines, providerLaunchError, engineForSession, capabilitiesOf } from '../server/providers.js';
import { buildConversation, readMessageText } from '../server/conversation.js';
import { buildTranscriptChanges } from '../server/changes.js';
import { findProfile } from '../server/profiles.js';
import { LAUNCH_PERMISSION_MODES } from '../server/config.js';
import { forkClaudeSession } from '../server/engines/claudeFork.js';
import { sdkPermissionResult } from '../server/agent.js';
import { GET as agentRoute } from '../src/routes/api/agent/+server.js';
import { GET as providersRoute } from '../src/routes/api/providers/+server.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-claude-engine-'));
// A stand-in for the binary the SDK spawns: its --help lists the efforts, its bytes the model ids.
const BIN = path.join(TMP, 'claude');
fs.writeFileSync(BIN, '#!/bin/sh\necho "  --effort <level>  Effort level (low, high, max)"\n# "opus" "claude-opus-4-8" "sonnet"\n', { mode: 0o755 });
const prevBin = process.env.HOOKED_CLAUDE_BIN;
process.env.HOOKED_CLAUDE_BIN = BIN;
afterAll(() => {
  if (prevBin === undefined) delete process.env.HOOKED_CLAUDE_BIN; else process.env.HOOKED_CLAUDE_BIN = prevBin;
  fs.rmSync(TMP, { recursive: true, force: true });
});
const claude = () => getEngine('claude');

describe('claude engine — a regular engine', () => {
  it('has a driver, like every built-in engine', async () => {
    for (const e of listEngines().filter((x) => x.builtin)) {
      for (const m of ['start', 'prompt', 'cancel', 'kill']) expect(typeof e.driver[m], `${e.id}.driver.${m}`).toBe('function');
    }
    expect(providerLaunchError('claude', { resume: true }) || '').not.toMatch(/cannot drive/);
    const body = await (await providersRoute()).json();
    expect(body.engines.filter((e) => e.builtin).every((e) => e.driver)).toBe(true);
  });

  it('is the engine of a record that names none', () => {
    expect(engineForSession(null).id).toBe('claude');
    expect(engineForSession({ id: 'x' }).id).toBe('claude');
    expect(engineForSession({ id: 'x', engine: 'pi' }).id).toBe('pi');
  });

  it('is the only built-in with connection profiles', () => {
    expect(capabilitiesOf('claude').profiles).toBe(true);
    expect(capabilitiesOf('pi').profiles).toBe(false);
  });

  it('validates models against the connection profile, efforts against the binary', () => {
    const e = claude();
    expect(e.validateModel('opus', { profile: findProfile(null) })).toBe(null);
    expect(e.validateModel('gpt-5', { profile: findProfile(null) })).toBe('unknown model: gpt-5');
    expect(e.validateModel('opus', { profile: null, profileId: 'gone' })).toBe('profile "gone" is no longer configured');
    expect(e.validateEffort('high')).toBe(null);
    expect(e.validateEffort('xhigh')).toBe('unknown effort: xhigh');
  });

  it('answers the pickers in the shape of the other engines', async () => {
    const o = await claude().options({ id: 'claude' });
    expect(o.models.map((m) => [m.name, m.label])).toEqual([['opus', 'Opus (default)'], ['claude-opus-4-8', 'Opus 4.8'], ['sonnet', 'Sonnet (default)']]);
    expect(o.models[0].thinking).toEqual(['low', 'high', 'max']);
    expect(o.thinkingLevels).toEqual(['low', 'high', 'max']);
    // the pickers' modes (dontAsk is accepted at launch, never offered)
    expect(o.modes.map((m) => m.id)).toEqual(LAUNCH_PERMISSION_MODES.filter((m) => m !== 'dontAsk'));
    // family aliases can never be hidden in Settings → Visible models
    expect(o.models.map((m) => m.hideable)).toEqual([false, true, false]);
    expect(o).toHaveProperty('activeModel');
  });

  it('serves a message of the transcript or of a sub-agent\'s, and a sub-agent\'s run', async () => {
    const file = path.join(TMP, 'msg.jsonl');
    fs.writeFileSync(file, JSON.stringify({ type: 'user', uuid: 'u-123456', message: { role: 'user', content: 'full text' } }) + '\n');
    expect(claude().messageText({ id: 's', file }, 'u-123456')).toBe(readMessageText(file, 'u-123456'));
    expect(claude().messageText({ id: 'sess-alpha', file }, 'u-123456', '../etc')).toBe(null);

    const fp = path.join(process.env.HOOKED_PROJECTS_DIR, '-Users-test-proj-alpha', 'sess-alpha', 'subagents', 'agent-aaa.jsonl');
    const res = await agentRoute({ url: new URL('http://x/api/agent?session=sess-alpha&agent=aaa') });
    expect(await res.json()).toEqual(JSON.parse(JSON.stringify({ agent: 'aaa', messages: buildConversation(fp, true), changes: buildTranscriptChanges(fp) })));
    expect((await agentRoute({ url: new URL('http://x/api/agent?session=sess-alpha&agent=nope') })).status).toBe(404);
  });
});

describe('claude engine — fork', () => {
  const line = (o) => JSON.stringify({ sessionId: 'src', ...o });
  function transcript() {
    const file = path.join(TMP, 'src.jsonl');
    fs.writeFileSync(file, [
      line({ type: 'user', uuid: 'aaaaaa-1', message: { role: 'user', content: 'one' } }),
      line({ type: 'assistant', uuid: 'aaaaaa-2', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }),
      line({ type: 'user', uuid: 'aaaaaa-3', message: { role: 'user', content: 'two' } }),
    ].join('\n') + '\n');
    return { id: 'src', file, project: '/p', model: 'claude-opus-4-8' };
  }

  it('writes the prefix up to the message under a new id, next to the source', () => {
    const source = transcript();
    const r = forkClaudeSession('src', { source, forkUuid: 'aaaaaa-2' }, { profileOf: () => null });
    expect(r).toMatchObject({ cwd: '/p', launch: { profile: undefined } });
    const out = fs.readFileSync(path.join(TMP, r.sessionId + '.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(out.map((j) => j.uuid)).toEqual(['aaaaaa-1', 'aaaaaa-2']);
    expect(out.every((j) => j.sessionId === r.sessionId)).toBe(true);
    r.discard();
    expect(fs.existsSync(path.join(TMP, r.sessionId + '.jsonl'))).toBe(false);
  });

  it('keeps the model asked for, and refuses a bad cut point', () => {
    const source = transcript();
    const r = forkClaudeSession('src', { source, forkUuid: 'aaaaaa-1', model: 'sonnet' });
    expect(r.launch.model).toBe('sonnet');
    r.discard();
    expect(() => forkClaudeSession('src', { source, forkUuid: 'x' })).toThrow('invalid message (uuid)');
    expect(() => forkClaudeSession('src', { source, forkUuid: 'zzzzzz-9' })).toThrow('message not found in transcript');
  });
});

describe('sdkPermissionResult', () => {
  it('passes a released wait through and keeps only what the SDK takes', () => {
    expect(sdkPermissionResult({ kind: 'question' }, null)).toBe(null);
    expect(sdkPermissionResult({ kind: 'plan' }, { behavior: 'deny', action: 'keep', feedback: '' }))
      .toEqual({ behavior: 'deny', message: 'Keep planning: the plan was not approved yet.' });
    expect(sdkPermissionResult({ kind: 'plan' }, { behavior: 'allow', action: 'approve', feedback: '' })).toEqual({ behavior: 'allow' });
    expect(sdkPermissionResult({ kind: 'permission', toolName: 'Bash' }, { behavior: 'allow' })).toEqual({ behavior: 'allow' });
  });
});
