import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseKnownProviders, parseCheck, storedProviders, wantsKey, piProfiles, withCatalog, namedModelProviders } from '../server/piAccounts.js';

describe('pi accounts parsing', () => {
  it('reads the provider list pi prints for an unknown one', () => {
    const out = '\x1b[31mUnknown provider "__hooked_list__".\x1b[0m\nProviders: amazon-bedrock, anthropic, mistral, openai-codex\n';
    expect(parseKnownProviders(out)).toEqual(['amazon-bedrock', 'anthropic', 'mistral', 'openai-codex']);
    expect(parseKnownProviders('nothing here')).toEqual([]);
  });

  it('reads `pi auth check --json`', () => {
    expect(parseCheck('{"status":"not_ready","provider":"mistral","reason":"credentials_not_configured"}\n'))
      .toEqual({ status: 'not_ready', reason: 'credentials_not_configured' });
    expect(parseCheck('{"status":"ready","provider":"anthropic"}')).toEqual({ status: 'ready', reason: null });
    expect(parseCheck('boom')).toEqual({ status: 'unknown', reason: null });
  });

  it('lists stored providers without reading their values', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-auth-'));
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ mistral: { type: 'api_key', key: 'x' }, 'Bad Key': {} }));
    expect(storedProviders(dir)).toEqual(['mistral']);
    expect(storedProviders(path.join(dir, 'missing'))).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('spots an API key prompt, not an OAuth paste prompt', () => {
    expect(wantsKey('\x1b[1mEnter Mistral API key:\x1b[0m ')).toBe(true);
    expect(wantsKey('Paste the code Anthropic shows after you sign in: (code#state): ')).toBe(false);
    expect(wantsKey('Enter Mistral API key: ••••\r\nSaved.\r\n')).toBe(false);
  });

  it('counts a provider with models in the catalog as signed in (extension sign-ins)', () => {
    const cat = new Set(['mistral']);
    expect(withCatalog({ id: 'mistral', status: 'not_ready', reason: 'credentials_not_configured' }, cat))
      .toEqual({ id: 'mistral', status: 'ready', reason: 'extension' });
    expect(withCatalog({ id: 'openai', status: 'not_ready', reason: 'x' }, cat).status).toBe('not_ready');
    expect(withCatalog({ id: 'mistral', status: 'ready', reason: null }, cat).reason).toBeNull();
  });

  it('groups pi providers by agent dir', () => {
    const list = piProfiles([
      { id: 'claude', engine: 'claude' },
      { id: 'pi', engine: 'pi', label: 'pi' },
      { id: 'mistral', engine: 'pi', label: 'Mistral' },
      { id: 'work', engine: 'pi', label: 'Work', agentDir: '/tmp/work-pi' },
    ]);
    expect(list.map((p) => [p.key, p.dir === '/tmp/work-pi'])).toEqual([['pi', false], ['work', true]]);
  });

  it('shows the model providers named by a profile\'s hooked providers, before any login', () => {
    const configs = [
      { id: 'pi', engine: 'pi' },
      { id: 'mistral', engine: 'pi', models: ['mistral/*', '*devstral*'] },
      { id: 'work', engine: 'pi', agentDir: '/tmp/work-pi', modelProvider: 'openai' },
      { id: 'vibe', engine: 'acp', models: ['zai/*'] },
    ];
    expect(namedModelProviders('/tmp/work-pi', configs)).toEqual(['openai']);
    expect(namedModelProviders(piProfiles(configs)[0].dir, configs)).toEqual(['mistral']);
  });
});
