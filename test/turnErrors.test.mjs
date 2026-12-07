import { describe, it, expect } from 'vitest';
import { isTransientError, retryDelayMs, errorSummary, RETRY_MAX } from '../server/engines/turnErrors.js';

describe('turnErrors', () => {
  it('tells temporary API errors from the others', () => {
    for (const m of [
      'API error occurred: Status 520 Content-Type "text/html"',
      'status code 503', 'HTTP/1.1 429 Too Many Requests', 'Error code: 529 overloaded_error',
      'request to https://api.mistral.ai failed, reason: socket hang up', 'TypeError: fetch failed', 'read ECONNRESET',
    ]) expect(isTransientError(m)).toBe(true);
    for (const m of ['Status 400 invalid model', 'API error occurred: Status 401 Unauthorized', 'context length exceeded', '', null]) {
      expect(isTransientError(m)).toBe(false);
    }
  });

  it('waits longer at each retry', () => {
    expect(RETRY_MAX).toBe(3);
    expect([1, 2, 3, 4].map(retryDelayMs)).toEqual([5000, 20000, 60000, 60000]);
  });

  it('turns an HTML error body into one plain line', () => {
    const body = '<!DOCTYPE html>\n<html><head><title>hooked.example | 520: Web server is returning an unknown error</title></head>\n<body><h1>Web server &amp; you</h1></body></html>';
    expect(errorSummary(`API error occurred: Status 520. Body: ${body}`))
      .toBe('API error occurred: Status 520. (hooked.example | 520: Web server is returning an unknown error)');
    expect(errorSummary('<html><body><h1>Bad &amp; gateway</h1></body></html>')).toBe('(Bad & gateway)');
    expect(errorSummary('line one\n# not a heading\n- nor a list')).toBe('line one # not a heading - nor a list');
    expect(errorSummary('a <b>c')).toBe('a \\<b>c');
    expect(errorSummary('x'.repeat(700))).toHaveLength(600);
  });
});
