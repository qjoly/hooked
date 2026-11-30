/*
 * The Stats extension's agent tool. Its description is part of every session's prompt prefix:
 * changing a byte changes it.
 */
'use strict';

module.exports = ({ httpRequest }) => ({ tools: [
  {
    // Its historical place in the core list: the prompt prefix stays byte-identical.
    after: 'search_sessions',
    name: 'get_stats',
    description: 'Statistiques d\'usage (coût, tokens) agrégées par jour / modèle / projet / outil.',
    inputSchema: {
      type: 'object',
      properties: {
        range: { type: 'string', description: 'fenêtre en jours (ex. "7", "30") ou "all" (défaut 7)' },
      },
      additionalProperties: false,
    },
    run: (a) => httpRequest('GET', '/api/stats' + (a.range ? '?range=' + encodeURIComponent(a.range) : '')),
  },
] });
