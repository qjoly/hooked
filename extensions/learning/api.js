/*
 * /api/learning. GET lists the library, recent reviews and live sessions' counters; `?name=` reads
 * one skill with its history. POST takes { op: 'review', id, focus? } | 'archive' | 'restore' |
 * 'delete' | 'lock' | 'unlock' ({ name }) | 'revert' ({ entry }).
 * /api/learning/view serves the desktop page as a declarative view (server/view.js).
 */
import { libDir, listLearned, readLearned, listReviews, archiveSkill, restoreSkill, deleteArchived, setLocked, revertEntry } from './server/library.js';
import { runReview, liveCounters } from './server/review.js';
import { learningView, learningViewAction } from './server/view.js';

export default (ctx) => ({
  '': {
    GET: (request) => {
      try {
        const name = new URL(request.url).searchParams.get('name');
        if (name) {
          const skill = readLearned(name);
          return skill ? ctx.json(skill) : ctx.fail(404, 'no such skill');
        }
        return ctx.json({ dir: libDir(), ...listLearned(), reviews: listReviews(), live: liveCounters() });
      } catch (e) {
        return ctx.fail(e.code === 400 ? 400 : 500, e.message || String(e));
      }
    },
    POST: async (request) => {
      const body = await ctx.readJson(request);
      if (!body || typeof body !== 'object') return ctx.fail(400, 'invalid request');
      try {
        switch (body.op) {
          case 'review': return ctx.ok({ review: await runReview(body.id, { focus: body.focus }) });
          case 'archive': archiveSkill(body.name); return ctx.ok();
          case 'restore': restoreSkill(body.name); return ctx.ok();
          case 'delete': deleteArchived(body.name); return ctx.ok();
          case 'lock': setLocked(body.name, true); return ctx.ok();
          case 'unlock': setLocked(body.name, false); return ctx.ok();
          case 'revert': revertEntry(body.entry); return ctx.ok();
          default: return ctx.fail(400, 'unknown op');
        }
      } catch (e) {
        return ctx.fail([400, 409].includes(e.code) ? e.code : 500, e.message || String(e));
      }
    },
  },
  view: {
    GET: (request) => ctx.json(learningView(new URL(request.url).searchParams.get('path'))),
    POST: async (request) => ctx.json(await learningViewAction((await ctx.readJson(request)) || {})),
  },
});
