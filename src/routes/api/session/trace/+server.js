// The desktop and Android apps still read a session's trace here: forwarded to the Trace extension
// (`/api/trace`). Drop once they call it.
import { json } from '@sveltejs/kit';
import { callExtensionRoute } from '#lib/server/core.js';

export async function GET({ url }) {
  const r = await callExtensionRoute('trace', '', { search: url.search });
  return r ? json(r.data, { status: r.status }) : json({ ok: false, error: 'not found' }, { status: 404 });
}
