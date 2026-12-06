/*
 * Prices beyond Claude's families: a provider's `prices`, and unpriced models (no Opus guess).
 */
import { describe, it, expect } from 'vitest';
import { priceFor, costForUsage } from '../server/pricing.js';
import { sanitizeProviders } from '../server/providerConfig.js';
import { summarizeJournal } from '../server/engines/journal.js';

const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000 };

describe('priceFor', () => {
  it('takes the provider table first, by exact id then glob', () => {
    const prices = { 'mistral-medium-latest': { in: 2, out: 6 }, 'devstral*': { in: 0.4, out: 2 }, '*': { in: 1, out: 1 } };
    expect(priceFor('mistral-medium-latest', { prices })).toEqual({ in: 2, out: 6 });
    expect(priceFor('devstral-small', { prices })).toEqual({ in: 0.4, out: 2 });
    expect(priceFor('claude-sonnet-4-6', { prices })).toEqual({ in: 1, out: 1 });
  });
  it('knows no Mistral model: unpriced without a guess, Opus with one (Claude transcripts)', () => {
    expect(priceFor('mistral-medium-latest', { guess: false })).toEqual({ in: 0, out: 0 });
    expect(priceFor('mistral/devstral-medium-latest')).toEqual({ in: 0, out: 0 });
    expect(priceFor('claude-haiku-4-5', { guess: false })).toEqual({ in: 1, out: 5 });
    expect(priceFor('unknown-model')).toEqual({ in: 5, out: 25 });
  });
  it('costForUsage passes the options through', () => {
    expect(costForUsage(usage, 'devstral', { prices: { '*': { in: 1.5, out: 7.5 } } }).total).toBeCloseTo(9, 9);
    expect(costForUsage(usage, 'devstral', { guess: false }).total).toBe(0);
  });
});

describe('provider prices', () => {
  it('are sanitised', () => {
    const out = sanitizeProviders({ vibe: { engine: 'acp', prices: { '*': { in: 1.5, out: 7.5 }, 'bad model': { in: 1, out: 1 }, x: { in: -1, out: 1 }, y: { in: '1', out: 1 } } } });
    expect(out.vibe.prices).toEqual({ '*': { in: 1.5, out: 7.5 } });
  });

  it('price an ACP journal whose agent reports no cost', () => {
    const read = {
      file: '/tmp/vibe/s1.jsonl',
      header: { id: 's1', provider: 'vibe', model: 'mistral-medium-latest', ts: '2026-12-01T10:00:00.000Z' },
      records: [{ t: 'usage_total', ts: '2026-12-01T10:01:00.000Z', input: 1_000_000, output: 1_000_000 }],
    };
    expect(summarizeJournal(read, 'vibe').cost).toBe(0);
    expect(summarizeJournal(read, 'vibe', { prices: { 'mistral-*': { in: 1.5, out: 7.5 } } }).cost).toBeCloseTo(9, 9);
  });
});
