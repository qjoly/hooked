import { agentSession, subscribeAgent, streamSnapshot } from '#lib/server/core.js';
import { sseStream } from '#lib/server/sse.js';

// Flux SSE PAR SESSION : pousse l'avancement d'un tour au fil de l'eau (texte en cours d'écriture,
// raisonnement, outil courant, état).
//
// Pourquoi un canal séparé de /api/stream : le flux global ne pousse qu'un « tick », sur lequel le
// client refetch tout le détail de session. C'est le bon rythme pour le transcript (une écriture par
// message) mais pas pour des deltas de tokens — on ne va pas relivrer 1000 messages plusieurs fois
// par seconde. Ici on n'envoie qu'un petit instantané (quelques centaines d'octets).
//
// Le tampon envoyé n'est PAS la source de vérité : dès que le message est bufferisé il tombe dans le
// transcript, et c'est le refetch normal qui l'affiche. Ce flux ne sert qu'à combler l'attente.
export function GET({ url }) {
  const id = url.searchParams.get('id');
  if (!id) return new Response('id required', { status: 400 });

  const encoder = new TextEncoder();
  const frame = (obj) => encoder.encode(`data: ${JSON.stringify(obj)}\n\n`);
  // Each frame is a full snapshot (the whole text and thinking so far), so a later one supersedes
  // an earlier one: while the client is behind (a slow phone, the hub through the node tunnel), only
  // the latest is kept and sent when it has room again. Without that, frames piled up unread in the
  // stream's queue, off the V8 heap, until the OOM killer took hooked down (sse.js).
  const stream = sseStream((sink) => {
    sink.send(encoder.encode('retry: 3000\n\n'));
    const st = agentSession(id);
    // Session non pilotée (terminée, ou ouverte hors hooked) : on le dit et on laisse le client
    // fermer plutôt que de tenir une connexion qui ne dira jamais rien.
    if (!st) {
      sink.send(frame({ live: false }));
      sink.close();
      return;
    }
    // État courant d'abord : un client qui s'abonne au milieu d'un tour voit tout de suite ce qui
    // a déjà été écrit, au lieu d'attendre le prochain delta.
    sink.send(frame({ live: true, ...streamSnapshot(st) }));
    let latest = null;
    sink.onDrain(() => {
      if (!latest) return;
      const snap = latest;
      latest = null;
      sink.send(frame({ live: true, ...snap }));
    });
    const unsubscribe = subscribeAgent(id, (snap) => {
      if (sink.backlogged) latest = snap;
      else { latest = null; sink.send(frame({ live: true, ...snap })); }
    });
    // Un proxy peut couper une connexion muette ; un tour peut rester silencieux longtemps
    // (un Bash lent). Commentaire SSE = trafic sans évènement côté client.
    const heartbeat = setInterval(() => { sink.send(encoder.encode(': ping\n\n')); }, 15000);
    return () => { unsubscribe(); clearInterval(heartbeat); };
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      // Nginx et compagnie tamponnent le SSE par défaut → le direct n'arrive plus en direct.
      'X-Accel-Buffering': 'no',
    },
  });
}
