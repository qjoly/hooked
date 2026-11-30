// Sessions launched before the GitHub extension moved call /api/pr-watch from their tools (their
// MCP server read tools.cjs at their launch): forwarded to the extension (`/api/github/pr-watch`).
import { json } from '@sveltejs/kit';
import { callExtensionRoute } from '#lib/server/core.js';

export async function POST({ request }) {
  const r = await callExtensionRoute('github', 'pr-watch', { method: 'POST', body: await request.json().catch(() => null) });
  return r ? json(r.data, { status: r.status }) : json({ error: 'not found' }, { status: 404 });
}
