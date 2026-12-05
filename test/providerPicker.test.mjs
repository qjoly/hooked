/*
 * Provider rules of the client (src/lib/providers.js): which provider a new session starts on,
 * badges, capabilities, hide lists, and what names the agent.
 */
import { describe, it, expect } from 'vitest';
import { effectiveProvider } from '../src/lib/providers.js';

describe('effectiveProvider (nouvelle session)', () => {
  it('les deux installés → le choix de l’utilisateur est respecté', () => {
    const both = { claude: true, pi: true };
    expect(effectiveProvider(both, 'claude')).toBe('claude');
    expect(effectiveProvider(both, 'pi')).toBe('pi');
  });
  it('un seul installé → on fixe le provider dessus, sélecteur caché', () => {
    expect(effectiveProvider({ claude: true, pi: false }, 'pi')).toBe('claude');
    expect(effectiveProvider({ claude: false, pi: true }, 'claude')).toBe('pi');
    expect(effectiveProvider({ claude: false, pi: false }, 'pi')).toBe('claude');
    expect(effectiveProvider(null, 'pi')).toBe('claude');
  });
});

// ── Provider registry on the client (any number of providers) ─────────────────────────────────
import { multiProvider, providerInfo, can, enabledProviderIds, setProviderList, providerBadgeStyle, providerEngine, defaultProviderId, legacyProviderId, isDefaultProvider, hiddenModelsFor } from '../src/lib/providers.js';
import { agentName } from '../src/lib/format.js';

describe('multiProvider', () => {
  it('true as soon as two providers are enabled, whichever they are', () => {
    expect(multiProvider({ claude: true, pi: false })).toBe(false);
    expect(multiProvider({ claude: false, pi: true, gemini: true })).toBe(true);
    expect(multiProvider({ claude: true, gemini: true })).toBe(true);
    expect(multiProvider(null)).toBe(false);
  });
  it('effectiveProvider keeps a custom provider when it is enabled', () => {
    expect(effectiveProvider({ claude: true, gemini: true }, 'gemini')).toBe('gemini');
    expect(effectiveProvider({ claude: false, pi: false, gemini: true }, 'pi')).toBe('gemini');
  });
});

describe('provider descriptors', () => {
  const LIST = [
    { id: 'claude', engine: 'claude', label: 'Claude', short: 'cc', color: null, capabilities: { plan: true } },
    { id: 'gemini', engine: 'acp', label: 'Gemini', short: 'gm', color: '#4285f4', capabilities: { plan: false, permissions: true } },
  ];
  it('fall back to the built-ins before the list arrives, and derive a label from an unknown id', () => {
    expect(providerInfo('claude', []).label).toBe('Claude');
    expect(providerInfo('pi', []).label).toBe('Pi');
    expect(providerInfo('my-agent', []).label).toBe('My Agent');
    expect(can('claude', 'plan', [])).toBe(true);
    expect(can('pi', 'plan', [])).toBe(false);
  });
  it('read labels, capabilities and badge colours from the server list', () => {
    expect(providerInfo('gemini', LIST).label).toBe('Gemini');
    expect(can('gemini', 'permissions', LIST)).toBe(true);
    expect(can('gemini', 'plan', LIST)).toBe(false);
    expect(providerBadgeStyle('gemini', LIST)).toBe('--prov:#4285f4');
    expect(providerBadgeStyle('claude', LIST)).toBe('');
    expect(enabledProviderIds({ gemini: true, claude: true, off: false }, LIST)).toEqual(['claude', 'gemini']);
  });
  it('name the agent per provider, the legacy one for a record that names none', () => {
    setProviderList(LIST);
    expect(agentName('gemini')).toBe('Gemini');
    expect(agentName(undefined)).toBe('Claude');
    setProviderList([]);
  });
  it('have no engine for an unknown provider', () => {
    expect(providerEngine('pi', [])).toBe('pi');
    expect(providerEngine('my-agent', [])).toBeNull();
  });
});

describe('default provider (server flags)', () => {
  const LIST = [
    { id: 'claude', engine: 'claude', label: 'Claude', legacy: true, isDefault: false, capabilities: {} },
    { id: 'pi', engine: 'pi', label: 'Pi', isDefault: true, hiddenModelsSetting: 'hiddenPiModels', capabilities: {} },
    { id: 'mistral', engine: 'pi', label: 'Mistral', hiddenModelsSetting: 'hiddenPiModels', hiddenModels: ['mistral/old'], capabilities: {} },
    { id: 'vibe', engine: 'acp', label: 'Vibe', hiddenModels: ['x'], capabilities: {} },
  ];
  it('follows isDefault for new sessions and legacy for records that name none', () => {
    expect(defaultProviderId(LIST)).toBe('pi');
    expect(legacyProviderId(LIST)).toBe('claude');
    expect(providerInfo(null, LIST).id).toBe('claude');
    expect(effectiveProvider({ claude: true, pi: true }, null, LIST)).toBe('pi');
    expect(effectiveProvider({ claude: true, pi: false }, null, LIST)).toBe('claude');
    expect(isDefaultProvider('pi', LIST)).toBe(true);
    expect(isDefaultProvider('claude', LIST)).toBe(false);
  });
  it('falls back to Claude before the list arrives', () => {
    expect(defaultProviderId([])).toBe('claude');
    expect(isDefaultProvider('claude', [])).toBe(true);
  });
  it('merges the shared hide list with the provider\'s own', () => {
    const settings = { hiddenPiModels: ['openai/gpt-4'], hiddenModels: ['claude-opus-4-1'] };
    expect(hiddenModelsFor('mistral', settings, LIST)).toEqual(['openai/gpt-4', 'mistral/old']);
    expect(hiddenModelsFor('vibe', settings, LIST)).toEqual(['x']);
    expect(hiddenModelsFor('claude', settings, [])).toEqual(['claude-opus-4-1']);
  });
});

describe('usesClaudeAccount', () => {
  it('follows the claude provider or the account capability of an enabled provider', async () => {
    const { usesClaudeAccount } = await import('../src/lib/providers.js');
    const list = [
      { id: 'claude', engine: 'claude', capabilities: { account: true } },
      { id: 'pi', engine: 'pi', capabilities: {} },
      { id: 'claude-bridge', engine: 'pi', capabilities: { account: true } },
    ];
    expect(usesClaudeAccount({ claude: true, pi: false }, list)).toBe(true);
    // the claude provider off, Claude through pi on: the account is still in use
    expect(usesClaudeAccount({ claude: false, pi: true, 'claude-bridge': true }, list)).toBe(true);
    expect(usesClaudeAccount({ claude: false, pi: true, 'claude-bridge': false }, list)).toBe(false);
    expect(usesClaudeAccount(null, list)).toBe(false);
  });
});

describe('anyProviderCan', () => {
  it('answers an extension\'s requiresCapability from the enabled providers', async () => {
    const { anyProviderCan } = await import('../src/lib/providers.js');
    const list = [
      { id: 'claude', engine: 'claude', capabilities: { account: true, mcp: true } },
      { id: 'pi', engine: 'pi', capabilities: { mcp: true } },
    ];
    expect(anyProviderCan({ claude: false, pi: true }, 'mcp', list)).toBe(true);
    expect(anyProviderCan({ claude: false, pi: true }, 'account', list)).toBe(false);
    expect(anyProviderCan({ claude: false, pi: true }, null, list)).toBe(true);
  });
});
