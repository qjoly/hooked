/*
 * The Digest extension's agent tool. Its description is part of every session's prompt prefix:
 * changing a byte changes it.
 */
'use strict';

module.exports = ({ httpRequest }) => ({ tools: [
  {
    // Its historical place in the core list: the prompt prefix stays byte-identical.
    after: ['get_stats', 'search_sessions'],
    name: 'get_digest',
    description: 'Digest quotidien (récap IA de l\'activité des sessions un jour donné). Sans `date` : index des digests + dernier disponible. Avec `date` (YYYY-MM-DD) : le digest de ce jour.',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'jour au format YYYY-MM-DD (défaut : liste tous les digests)' },
      },
      additionalProperties: false,
    },
    run: (a) => httpRequest('GET', '/api/digest' + (a.date ? '?date=' + encodeURIComponent(a.date) : '')),
  },
] });
