/*
 * /api/learning. GET lists the library, recent reviews and live sessions' counters; `?name=` reads
 * one skill with its history. POST takes { op: 'review', id, focus? } | 'archive' | 'restore' |
 * 'delete' | 'lock' | 'unlock' ({ name }) | 'revert' ({ entry }).
 */
import { json } from '@sveltejs/kit';
import { gated } from '#lib/server/extensions.js';
import { ok, fail, readJson } from '#lib/server/respond.js';
import { libDir, listLearned, readLearned, listReviews, archiveSkill, restoreSkill, deleteArchived, setLocked, revertEntry } from './server/library.js';
import { runReview, liveCounters } from './server/review.js';

export const GET = gated('learning', ({ url }) => {
  try {
    const name = url.searchParams.get('name');
    if (name) {
      const skill = readLearned(name);
      return skill ? json(skill) : fail(404, 'no such skill');
    }
    return json({ dir: libDir(), ...listLearned(), reviews: listReviews(), live: liveCounters() });
  } catch (e) {
    return fail(e.code === 400 ? 400 : 500, e.message || String(e));
  }
});

export const POST = gated('learning', async ({ request }) => {
  const body = await readJson(request);
  if (!body || typeof body !== 'object') return fail(400, 'invalid request');
  try {
    switch (body.op) {
      case 'review': return ok({ review: await runReview(body.id, { focus: body.focus }) });
      case 'archive': archiveSkill(body.name); return ok();
      case 'restore': restoreSkill(body.name); return ok();
      case 'delete': deleteArchived(body.name); return ok();
      case 'lock': setLocked(body.name, true); return ok();
      case 'unlock': setLocked(body.name, false); return ok();
      case 'revert': revertEntry(body.entry); return ok();
      default: return fail(400, 'unknown op');
    }
  } catch (e) {
    return fail([400, 409].includes(e.code) ? e.code : 500, e.message || String(e));
  }
});
