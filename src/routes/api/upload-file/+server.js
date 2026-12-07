import { saveUpload } from '#lib/server/core.js';
import { ok, fail } from '#lib/server/respond.js';

// Any file attached in the composer, as the raw body; the original name comes URI-encoded in
// X-File-Name. Answers its server-side path, which the composer puts in the message.
export async function POST({ request }) {
  let buf;
  try {
    buf = Buffer.from(await request.arrayBuffer());
  } catch (e) {
    // adapter-node aborts the body stream past BODY_SIZE_LIMIT with a 413 SvelteKitError.
    if (e && e.status === 413) {
      return fail(413, 'file too large for the server request limit (BODY_SIZE_LIMIT, ' + (process.env.BODY_SIZE_LIMIT || '512K') + ')');
    }
    return fail(400, 'invalid request body');
  }
  let name = request.headers.get('x-file-name') || '';
  try { name = decodeURIComponent(name); } catch (_) { /* keep the raw header */ }
  try {
    return ok(saveUpload(buf, name));
  } catch (e) {
    return fail(e.code === 400 || e.code === 413 ? e.code : 500, e.message || String(e));
  }
}
