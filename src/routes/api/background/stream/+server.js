import { resolveBackgroundOutput, subscribeFileStream } from '#lib/server/core.js';
import { sseStream } from '#lib/server/sse.js';

// Flux SSE du log (.output) d'un job de fond Bash. Le client passe `id` (session) + `taskId` ;
// le SERVEUR résout le chemin du fichier depuis les jobs détectés de la session (jamais un chemin
// fourni par le client → anti path-traversal). Événements : `seed` (queue initiale, base64),
// `data` (octets ajoutés, base64), `unavailable` (pas de log pour ce job — Monitor/Wakeup, etc.).
// Backlog bounded (sse.js): a client too far behind is cut, and gets a fresh `seed` on reconnect.
export function GET({ url }) {
  const id = url.searchParams.get('id');
  const taskId = url.searchParams.get('taskId');
  const file = resolveBackgroundOutput(id, taskId);
  const encoder = new TextEncoder();
  const stream = sseStream((sink) => {
    const send = (event, data) => { sink.send(encoder.encode(`event: ${event}\ndata: ${data}\n\n`)); };
    sink.send(encoder.encode('retry: 2000\n\n'));
    if (!file) { send('unavailable', ''); return; }
    return subscribeFileStream(file, send);
  });
  return new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' },
  });
}
