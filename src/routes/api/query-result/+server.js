// The desktop and Android apps still read a Grafana query of a session here: forwarded to the
// Grafana views extension (`/api/grafana/result`). Drop once they call it.
import { json } from '@sveltejs/kit';
import { callExtensionRoute } from '#lib/server/core.js';

export async function GET({ url }) {
  const r = await callExtensionRoute('grafana', 'result', { search: url.search });
  return r ? json(r.data, { status: r.status }) : json({ error: 'Query not found' }, { status: 404 });
}
