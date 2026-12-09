import { describe, expect, test, vi } from 'vitest';
import { sseStream } from '#lib/server/sse.js';

const bytes = (n) => new Uint8Array(n);

describe('sseStream', () => {
  test('a client that stops reading is cut past the backlog limit, and the cleanup runs once', async () => {
    const cleanup = vi.fn();
    let sink;
    const stream = sseStream((s) => { sink = s; return cleanup; }, { maxBacklog: 1000, highWaterMark: 100 });
    const reader = stream.getReader(); // never reads: the socket behind it is backed up
    let sent = 0;
    while (sink.send(bytes(100))) sent++;
    expect(sent).toBe(10); // 10 × 100 B queued, the 11th would exceed 1000
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(sink.send(bytes(1))).toBe(false);
    await expect(reader.read()).rejects.toThrow(/too slow/);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  test('a client that keeps up is never cut', async () => {
    let sink;
    const stream = sseStream((s) => { sink = s; }, { maxBacklog: 1000, highWaterMark: 100 });
    const reader = stream.getReader();
    for (let i = 0; i < 100; i++) {
      expect(sink.send(bytes(500))).toBe(true);
      const { value } = await reader.read();
      expect(value.byteLength).toBe(500);
    }
  });

  test('backlogged and onDrain let a producer keep only its latest frame', async () => {
    let sink;
    const stream = sseStream((s) => { sink = s; }, { highWaterMark: 10 });
    const reader = stream.getReader();
    let latest = null;
    sink.onDrain(() => { if (latest) { const l = latest; latest = null; sink.send(l); } });
    const push = (b) => { if (sink.backlogged) latest = b; else sink.send(b); };
    push(bytes(10)); // fills the queue
    expect(sink.backlogged).toBe(true);
    push(bytes(1)); push(bytes(2)); push(bytes(3)); // superseded while the client is behind
    expect((await reader.read()).value.byteLength).toBe(10);
    expect((await reader.read()).value.byteLength).toBe(3); // only the latest, sent on drain
  });

  test('close ends the stream normally and runs the cleanup; cancel too', async () => {
    const a = vi.fn();
    let sink;
    const s1 = sseStream((s) => { sink = s; return a; });
    sink.send(bytes(3));
    sink.close();
    const r = s1.getReader();
    expect((await r.read()).value.byteLength).toBe(3);
    expect((await r.read()).done).toBe(true);
    expect(a).toHaveBeenCalledTimes(1);

    const b = vi.fn();
    const s2 = sseStream(() => b);
    await s2.cancel();
    expect(b).toHaveBeenCalledTimes(1);
  });

  test('a close during setup still runs the cleanup setup returns', () => {
    const c = vi.fn();
    sseStream((s) => { s.close(); return c; });
    expect(c).toHaveBeenCalledTimes(1);
  });
});
