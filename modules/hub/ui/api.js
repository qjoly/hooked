import { jget, jpost } from '#lib/api.js';

export const getHubNodes = () => jget('/api/hub/nodes');

async function jdelete(url) {
  const r = await fetch(url, { method: 'DELETE' });
  const d = await r.json().catch(() => ({}));
  return { ok: r.ok && d.ok, status: r.status, data: d };
}

// Enrolment (modules/hub/api.js): one-time codes a new machine exchanges for its node token.
export const getEnrollCodes = () => jget('/api/hub/enroll-codes');
export const createEnrollCode = (label) => jpost('/api/hub/enroll-codes', { label });
export const cancelEnrollCode = (id) => jdelete('/api/hub/enroll-codes?id=' + encodeURIComponent(id));
export const revokeHubNode = (id) => jdelete('/api/hub/nodes?id=' + encodeURIComponent(id));
