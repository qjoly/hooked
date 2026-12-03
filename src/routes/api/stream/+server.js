import { addClient } from '#lib/server/live.js';
import { sseStream } from '#lib/server/sse.js';

// Flux SSE temps réel : pousse « tick » à chaque évènement de hook / update de transcript.
// Backlog bounded (sse.js): a client that stops reading is cut, and refetches on reconnect.
export function GET() {
  const encoder = new TextEncoder();
  const stream = sseStream((sink) => {
    sink.send(encoder.encode('retry: 3000\n\n'));
    return addClient(sink);
  });
  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}
