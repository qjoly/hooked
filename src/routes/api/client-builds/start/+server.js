import { json } from '@sveltejs/kit';
import { startClientBuild } from '#lib/server/core.js';

// Starts building a platform from the checkout the service runs. Body: { platform }.
export async function POST({ request }) {
  const body = await request.json().catch(() => ({}));
  try {
    return json(await startClientBuild(body && body.platform));
  } catch (e) {
    return json({ error: e.code || 'build_failed', message: e.message }, { status: e.code ? 400 : 500 });
  }
}
