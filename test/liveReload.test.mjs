/*
 * live.js keeps its state on globalThis so it survives a Vite hot-reload, and ensureStarted() returns
 * early once `started`. After a re-execution of the module (a deploy that pulled a new version of it)
 * the previous generation's heartbeat and watchers kept running with the OLD client contract
 * (controller.enqueue) against the new sinks (.send): every new client was evicted within 4 s and the
 * global stream went silent. A re-execution must stop the old producers; the next client recreates them.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const sink = () => ({ send: vi.fn(() => true), close: vi.fn() });
const load = () => import('#lib/server/live.js?gen=' + Math.random());

beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => {
  const { stopLive } = await load();
  stopLive();
  vi.useRealTimers();
  delete globalThis.__hookedLive;
});

describe('live.js re-execution', () => {
  it('a new client receives the tick after the module was re-executed', async () => {
    const old = await load();
    // The previous generation's client contract: a stale sink that lacks .send().
    old.addClient({ enqueue() {}, close() {} });
    const fresh = await load(); // re-execution: state (globalThis) survives, `started` was true
    const c = sink();
    fresh.addClient(c);
    await vi.advanceTimersByTimeAsync(4100);
    expect(c.send).toHaveBeenCalled();
    expect(new TextDecoder().decode(c.send.mock.calls[0][0])).toBe('data: tick\n\n');
  });

  it('stopLive stops the heartbeat', async () => {
    const live = await load();
    const c = sink();
    live.addClient(c);
    await vi.advanceTimersByTimeAsync(4100);
    const n = c.send.mock.calls.length;
    expect(n).toBeGreaterThan(0);
    live.stopLive();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(20000);
    expect(c.send.mock.calls.length).toBe(n);
  });
});
