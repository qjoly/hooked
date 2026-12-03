// Server-Sent Events with a bounded backlog.
//
// A ReadableStream's `enqueue()` never refuses a chunk: it only lowers `desiredSize`. The SvelteKit
// node adapter stops reading the body while the socket is backed up (`res.write()` returning false,
// until `drain`), so whatever an endpoint pushes for a slow client piles up in the stream's queue.
// Those are Uint8Arrays, outside the V8 heap and its limit: nothing stops the process before the
// kernel's OOM killer does. Seen live: 47 GB in 40 minutes, a busy session's `/api/session/stream`
// followed from a hub through the node tunnel in chunked mode (one HTTPS round trip per chunk),
// every frame carrying the whole text and thinking written so far, ~16 frames a second.
//
// `sseStream(setup)` hands `setup` a sink instead of the raw controller:
//   send(bytes)  queue bytes; past `maxBacklog` queued bytes the client is cut (the stream errors,
//                which frees the queue at once) and the cleanup runs. Returns false once cut/closed.
//   backlogged   true while the client has not read what was already queued: a producer whose
//                frames supersede each other keeps only the latest one until `onDrain`.
//   onDrain(fn)  fn runs when the client has room again.
//   close()      end the stream normally (and run the cleanup).
// `setup` returns its cleanup (or nothing). It runs exactly once: on close, on cut, or when the
// client goes away. Every SSE client reconnects on its own and each endpoint replays its state on
// connect, so cutting a client that fell this far behind loses nothing it cannot get back.

export const SSE_HIGH_WATER = 64 * 1024;
export const SSE_MAX_BACKLOG = 4 * 1024 * 1024;

export function sseStream(setup, { maxBacklog = SSE_MAX_BACKLOG, highWaterMark = SSE_HIGH_WATER } = {}) {
  let cleanup = null;
  let ended = false;
  let drain = null;
  const end = () => {
    if (ended) return false;
    ended = true;
    drain = null;
    const c = cleanup;
    cleanup = null;
    try { c?.(); } catch (_) { /* best effort */ }
    return true;
  };

  return new ReadableStream({
    start(controller) {
      const sink = {
        send(bytes) {
          if (ended) return false;
          const queued = highWaterMark - controller.desiredSize;
          if (queued + bytes.byteLength > maxBacklog) {
            end();
            try { controller.error(new Error('SSE client too slow: backlog over limit')); } catch (_) { /* already closed */ }
            return false;
          }
          try { controller.enqueue(bytes); return true; } catch (_) { end(); return false; }
        },
        get backlogged() { return !ended && controller.desiredSize <= 0; },
        onDrain(fn) { drain = fn; },
        close() {
          if (!end()) return;
          try { controller.close(); } catch (_) { /* already closed */ }
        },
      };
      const c = setup(sink);
      if (typeof c === 'function') {
        if (ended) { try { c(); } catch (_) { /* best effort */ } } else cleanup = c;
      }
    },
    pull() { if (!ended) drain?.(); },
    cancel() { end(); },
  }, new ByteLengthQueuingStrategy({ highWaterMark }));
}
