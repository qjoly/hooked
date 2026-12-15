/*
 * argv of a headless `pi -p` call (utility calls: digest, auto-tags, follow-ups...).
 */
import { describe, it, expect } from 'vitest';
import { piHeadlessArgs } from '../server/piCli.js';

describe('piHeadlessArgs', () => {
  it('passes the provider args first, so an extension provider has its models', () => {
    const provider = { id: 'claude-bridge', engine: 'pi', args: ['-e', 'npm:pi-claude-bridge@0.13.0'] };
    expect(piHeadlessArgs('hi', { model: 'claude-bridge/claude-opus-5-5', extraArgs: ['--no-tools'], provider }))
      .toEqual(['-e', 'npm:pi-claude-bridge@0.13.0', '-p', 'hi', '--no-session', '--no-tools', '--model', 'claude-bridge/claude-opus-5-5']);
  });

  it('works without a provider or a model', () => {
    expect(piHeadlessArgs('hi')).toEqual(['-p', 'hi', '--no-session']);
  });
});
