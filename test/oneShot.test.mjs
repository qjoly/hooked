/*
 * Utility calls (server/oneShot.js): which provider runs them, with fake engines in place of the CLIs.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-oneshot-'));
process.env.HOOKED_DATA_DIR = path.join(TMP, 'data');
process.env.HOOKED_NO_RESUME = '1';
fs.mkdirSync(process.env.HOOKED_DATA_DIR, { recursive: true });

let reg, settings, mod;
const calls = [];
// A fake engine: answers `<engine>:<provider>`, or is unavailable for the providers listed.
const fake = (id, { unavailable = [] } = {}) => ({
  id,
  capabilities: {},
  oneShot: async (p, prompt, opts) => {
    calls.push({ engine: id, provider: p.id, prompt, opts });
    if (unavailable.includes(p.id)) return { unavailable: 'not installed' };
    return { ok: true, text: opts.json ? '{"who":"' + p.id + '"}' : `${id}:${p.id}` };
  },
});
const write = (providers, extra = {}) => settings.writeSettings({ providers, ...extra });

beforeAll(async () => {
  settings = await import('../server/settings.js');
  reg = await import('../server/providers.js');
  mod = await import('../server/oneShot.js');
  reg.registerEngine(fake('fake-a', { unavailable: ['a-down'] }));
  reg.registerEngine(fake('fake-b'));
  reg.registerEngine({ id: 'fake-none', capabilities: {} });
});
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const P = (id, engine, enabled = 'on') => ({ id, engine, enabled });

describe('utilityBackends', () => {
  const engineOf = (id) => ({ claude: { oneShot() {} }, pi: { oneShot() {} }, acp: {} }[id] || null);
  const configs = [P('claude', 'claude'), P('pi', 'pi'), P('mistral', 'pi'), P('vibe', 'acp')];

  it('keeps settings order (Claude, then pi) and skips engines without the hook', () => {
    expect(mod.utilityBackends(configs, { engineOf }).map((p) => p.id)).toEqual(['claude', 'pi', 'mistral']);
  });
  it('drops providers switched off', () => {
    expect(mod.utilityBackends([P('claude', 'claude', 'off'), ...configs.slice(1)], { engineOf }).map((p) => p.id)).toEqual(['pi', 'mistral']);
  });
  it('puts the chosen provider first', () => {
    expect(mod.utilityBackends(configs, { engineOf, wanted: 'mistral' }).map((p) => p.id)).toEqual(['mistral', 'claude', 'pi']);
  });
  it('tries a session\'s provider before the others on its engine', () => {
    const prefer = configs[2];
    expect(mod.utilityBackends(configs, { engineOf, prefer }).map((p) => p.id)).toEqual(['claude', 'mistral', 'pi']);
    // A provider without the hook is no preference.
    expect(mod.utilityBackends(configs, { engineOf, prefer: configs[3] }).map((p) => p.id)).toEqual(['claude', 'pi', 'mistral']);
  });
});

describe('oneShot', () => {
  const base = { claude: 'off', pi: 'off' };

  it('runs on the first provider able to, passing the options through', async () => {
    write({ ...base, none: { engine: 'fake-none' }, a: { engine: 'fake-a' }, b: { engine: 'fake-b' } });
    calls.length = 0;
    const r = await mod.oneShot('hello', { purpose: 'test', model: 'small', timeout: 5 });
    expect(r).toEqual({ ok: true, text: 'fake-a:a', error: '', provider: 'a' });
    expect(calls).toEqual([{ engine: 'fake-a', provider: 'a', prompt: 'hello', opts: { model: 'small', timeout: 5, json: false, purpose: 'test' } }]);
  });

  it('moves on when a provider is unavailable, not when it fails', async () => {
    write({ ...base, 'a-down': { engine: 'fake-a' }, b: { engine: 'fake-b' } });
    expect((await mod.oneShot('x')).provider).toBe('b');
  });

  it('honours utilityProvider and parses JSON when asked', async () => {
    write({ ...base, a: { engine: 'fake-a' }, b: { engine: 'fake-b' } }, { utilityProvider: 'b' });
    expect(await mod.oneShot('x', { json: true })).toMatchObject({ ok: true, provider: 'b', json: { who: 'b' } });
    write({ ...base, a: { engine: 'fake-a' }, b: { engine: 'fake-b' } }, { utilityProvider: 'gone' });
    expect(settings.readSettings().utilityProvider).toBe('');
  });

  it('runs on the caller\'s provider before utilityProvider, and falls back when it cannot', async () => {
    write({ ...base, a: { engine: 'fake-a' }, b: { engine: 'fake-b' }, 'a-down': { engine: 'fake-a' } }, { utilityProvider: 'b' });
    expect((await mod.oneShot('x', { provider: 'a' })).provider).toBe('a');
    expect((await mod.oneShot('x', { provider: '' })).provider).toBe('b');
    expect((await mod.oneShot('x', { provider: 'gone' })).provider).toBe('a');
    calls.length = 0;
    expect((await mod.oneShot('x', { provider: 'a-down' })).provider).toBe('a');
    expect(calls.map((c) => c.provider)).toEqual(['a-down', 'a']);
  });

  it('says why when nobody can', async () => {
    write({ ...base, 'a-down': { engine: 'fake-a' } }, { utilityProvider: '' });
    expect(await mod.oneShot('x', { json: true })).toEqual({
      ok: false, text: '', error: 'no provider can run utility calls (a-down: not installed)', provider: null, json: null,
    });
  });

  it('the built-in engines have the hook, ACP does not', () => {
    expect(typeof reg.getEngine('claude').oneShot).toBe('function');
    expect(typeof reg.getEngine('pi').oneShot).toBe('function');
    expect(reg.getEngine('acp').oneShot).toBeUndefined();
  });
});

describe('the pi backend', () => {
  // A fake `pi` whose catalogue holds one model of the `cb` provider.
  const bin = path.join(TMP, 'fake-pi');
  fs.writeFileSync(bin, '#!/bin/sh\necho "provider model context max-out thinking images"\necho "cb haiku-x 200K 64K yes no"\n', { mode: 0o755 });
  const cb = { id: 'cb', engine: 'pi', command: bin, defaultModel: 'cb/opus-x' };

  it('takes a model of the catalogue, else the provider\'s default model', async () => {
    const { oneShotModel } = await import('../server/piCli.js');
    expect(await oneShotModel(cb, 'cb/haiku-x')).toBe('cb/haiku-x');
    expect(await oneShotModel(cb, 'haiku-x')).toBe('cb/haiku-x');
    // Not in the catalogue (a Claude alias), or none: the provider's default, not pi's.
    expect(await oneShotModel(cb, 'sonnet')).toBe('cb/opus-x');
    expect(await oneShotModel(cb, null)).toBe('cb/opus-x');
    expect(await oneShotModel({ ...cb, defaultModel: 'opus-x', modelProvider: 'cb' }, null)).toBe('cb/opus-x');
    expect(await oneShotModel({ ...cb, defaultModel: null }, null)).toBe(null);
  });
});

describe('the Claude backend', () => {
  it('stays traceless and maps the small model to Haiku', async () => {
    const { claudeOneShotArgs } = await import('../server/engines/claudeOneShot.js');
    const tail = ['--no-session-persistence', '--tools', '', '--strict-mcp-config', '--disable-slash-commands', '--settings', '{"disableAllHooks":true}'];
    expect(claudeOneShotArgs('small')).toEqual(['-p', '--output-format', 'json', '--model', 'haiku', ...tail]);
    expect(claudeOneShotArgs('sonnet')).toEqual(['-p', '--output-format', 'json', '--model', 'sonnet', ...tail]);
    expect(claudeOneShotArgs('bad model;')).toEqual(['-p', '--output-format', 'json', ...tail]);
    expect(claudeOneShotArgs(null)).toEqual(['-p', '--output-format', 'json', ...tail]);
  });

  it('hands a signed-out CLI over to the next provider', async () => {
    const { claudeOneShotResult } = await import('../server/engines/claudeOneShot.js');
    expect(claudeOneShotResult(0, '{"type":"result","is_error":false,"result":"hi"}', '')).toEqual({ ok: true, text: 'hi', error: '' });
    expect(claudeOneShotResult(1, '{"type":"result","is_error":true,"result":"Not logged in · Please run /login"}', '')).toEqual({ unavailable: 'claude is not signed in' });
    expect(claudeOneShotResult(1, '', 'Invalid API key · Please run /login')).toEqual({ unavailable: 'claude is not signed in' });
    expect(claudeOneShotResult(1, '{"type":"result","is_error":true,"result":"Overloaded"}', '').error).toBe('claude -p failed (exit 1): Overloaded');
  });
});
