/*
 * /api/stats: GET ?range= (days, or 'all') → the aggregates of the sessions over that range.
 * The aggregation itself stays in the core (ctx.buildStats): it walks the same scans as the session
 * list. The agent tool get_stats calls this route; it stays in the core list of tools.
 */
export default (ctx) => ({
  '': {
    GET(request) {
      const range = new URL(request.url).searchParams.get('range');
      const days = range === 'all' ? 0 : parseInt(range || '7', 10);
      return ctx.json(ctx.buildStats(days));
    },
  },
});
