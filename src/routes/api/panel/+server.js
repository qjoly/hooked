// The desktop app (and sessions launched before Panels became an extension, whose show_panel posts
// here) still use /api/panel: forwarded to the Panels extension (`/api/panels`). Drop once they
// moved.
import { json } from '@sveltejs/kit';
import { callExtensionRoute } from '#lib/server/core.js';

const forward = async (method, body) => {
  const r = await callExtensionRoute('panels', '', { method, body });
  return r ? json(r.data, { status: r.status }) : json({ error: 'not found' }, { status: 404 });
};

export const GET = () => forward('GET');
export const POST = async ({ request }) => forward('POST', await request.json().catch(() => null));
