/*
 * The Learning page as a declarative view (docs/extensions.md, "Declarative view").
 *   GET  ?path= ''              the library: live sessions, skills, archived skills, last reviews
 *               'skill/<name>'  one skill: its SKILL.md and its history
 *               'reviews'       the review log
 *   POST { op, name?, entry?, id? } from its buttons: the same ops as POST /api/learning.
 * A review runs in the background: the button answers at once and the list shows it running.
 */
import path from 'node:path';
import { listLearned, readLearned, listReviews, archiveSkill, restoreSkill, deleteArchived, setLocked, revertEntry } from './library.js';
import { runReview, liveCounters } from './review.js';
import { TURN_INTERVAL, TOOL_INTERVAL } from '../lib/learning.js';

const button = (label, action, extra = {}) => ({ type: 'button', label, action, ...extra });
const post = (body, extra = {}) => ({ post: 'view', body, ...extra });
const back = () => button('Back', { view: '' });
const short = (id) => String(id || '').slice(0, 8);
const firstLine = (s, max) => { const l = String(s || '').split('\n')[0]; return l.length > max ? l.slice(0, max - 1) + '…' : l; };

export function ago(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

function liveItems(live) {
  return live.map((c) => ({
    key: 'live-' + c.id,
    title: (c.cwd ? path.basename(c.cwd) : 'session') + ' · ' + short(c.id),
    subtitle: [
      `${c.turns}/${TURN_INTERVAL} turns`,
      `${c.toolIters}/${TOOL_INTERVAL} tool steps`,
      c.lastReviewAt ? 'last review ' + ago(c.lastReviewAt) : null,
    ].filter(Boolean).join(' · '),
    badges: [c.engine ? { label: c.engine, tone: 'muted' } : null, c.running ? { label: 'reviewing', tone: 'warn' } : null].filter(Boolean),
    actions: [
      button('Open', { open: { session: c.id } }),
      ...(c.running ? [] : [button('Review now', post({ op: 'review', id: c.id }), { icon: 'play' })]),
    ],
  }));
}

function skillItem(s) {
  const badges = [s.locked ? { label: 'locked', tone: 'warn' } : null, s.archived ? { label: 'archived', tone: 'muted' } : null].filter(Boolean);
  const actions = s.archived
    ? [
      button('Restore', post({ op: 'restore', name: s.name })),
      button('Delete', post({ op: 'delete', name: s.name }, { confirm: `Delete "${s.name}" for good?` }), { tone: 'danger' }),
    ]
    : [
      button(s.locked ? 'Unlock' : 'Lock', post({ op: s.locked ? 'unlock' : 'lock', name: s.name })),
      button('Archive', post({ op: 'archive', name: s.name })),
    ];
  return {
    key: (s.archived ? 'archived-' : 'skill-') + s.name,
    title: s.name,
    subtitle: 'Updated ' + ago(s.updatedAt),
    text: firstLine(s.description, 260),
    badges,
    actions: [button('Open', { view: 'skill/' + s.name }), ...actions],
  };
}

function reviewItem(r) {
  const applied = r.applied || [];
  const rejected = r.rejected || [];
  const summary = applied.length
    ? applied.map((a) => `${a.op} ${a.name}`).join(', ')
    : r.error ? r.error : 'Nothing to keep';
  return {
    key: 'review-' + r.id,
    title: ago(r.startedAt) + ' · ' + short(r.session),
    subtitle: [
      r.trigger,
      r.turns != null ? `${r.turns} turns` : null,
      typeof r.costUsd === 'number' ? `$${r.costUsd.toFixed(2)}` : null,
      rejected.length ? `${rejected.length} rejected` : null,
    ].filter(Boolean).join(' · '),
    text: firstLine(summary, 260),
    badges: [r.error ? { label: 'error', tone: 'error' } : applied.length ? { label: `${applied.length} written`, tone: 'ok' } : null].filter(Boolean),
    actions: r.session ? [button('Open session', { open: { session: r.session } })] : [],
  };
}

function libraryView({ live, skills, archived, reviews }) {
  const recent = reviews.slice(0, 5);
  return {
    type: 'column',
    refresh: 10,
    children: [
      { type: 'section', title: 'Live sessions' },
      live.length
        ? { type: 'list', items: liveItems(live) }
        : { type: 'empty', text: 'No live session to review. Claude and pi sessions driven by hooked show here.' },
      { type: 'section', title: `Skills (${skills.length})` },
      skills.length
        ? { type: 'list', items: skills.map(skillItem) }
        : { type: 'empty', text: `No skill yet. A session reviews itself every ${TURN_INTERVAL} turns or ${TOOL_INTERVAL} tool steps.` },
      { type: 'section', title: 'Last reviews', actions: reviews.length > recent.length ? [button(`All ${reviews.length}`, { view: 'reviews' })] : [] },
      recent.length ? { type: 'list', items: recent.map(reviewItem) } : { type: 'empty', text: 'No review yet.' },
      ...(archived.length ? [{ type: 'section', title: `Archived (${archived.length})` }, { type: 'list', items: archived.map(skillItem) }] : []),
    ],
  };
}

const REVERTIBLE = new Set(['create', 'update', 'revert']);

function historyItem(e, active) {
  return {
    key: 'entry-' + e.id,
    title: e.op + ' · ' + ago(e.ts),
    subtitle: [e.session ? 'session ' + short(e.session) : null, e.of ? 'of ' + e.of : null].filter(Boolean).join(' · '),
    text: e.reason ? firstLine(e.reason, 260) : '',
    actions: [
      ...(e.session ? [button('Open session', { open: { session: e.session } })] : []),
      ...(active && REVERTIBLE.has(e.op) && e.id
        ? [button('Revert', post({ op: 'revert', entry: e.id }, { confirm: e.before == null ? `Revert archives "${e.name}". Go on?` : `Put back the content before this ${e.op}?` }))]
        : []),
    ],
  };
}

function skillView(name, { skills, archived }) {
  const info = [...skills, ...archived].find((s) => s.name === name);
  const skill = info && readLearned(name);
  if (!skill) return { type: 'column', children: [{ type: 'section', title: name, actions: [back()] }, { type: 'empty', text: 'This skill is gone.' }] };
  const { actions } = skillItem(info);
  return {
    type: 'column',
    children: [
      { type: 'section', title: name, actions: [back(), ...actions.slice(1)] },
      { type: 'text', value: info.path, tone: 'muted', mono: true },
      { type: 'text', value: skill.raw, mono: true },
      { type: 'section', title: 'History' },
      skill.history.length
        ? { type: 'list', items: skill.history.map((e) => historyItem(e, !info.archived)) }
        : { type: 'empty', text: 'No recorded change.' },
    ],
  };
}

function reviewsView(reviews) {
  return {
    type: 'column',
    refresh: 10,
    children: [
      { type: 'section', title: 'Reviews', actions: [back()] },
      reviews.length ? { type: 'list', items: reviews.map(reviewItem) } : { type: 'empty', text: 'No review yet.' },
    ],
  };
}

export function learningView(p, { live = liveCounters } = {}) {
  const [page, ...rest] = String(p || '').split('/');
  const lib = listLearned();
  if (page === 'skill' && rest.length) return skillView(rest.join('/'), lib);
  if (page === 'reviews') return reviewsView(listReviews(200));
  return libraryView({ live: live(), skills: lib.skills, archived: lib.archived, reviews: listReviews(50) });
}

// How long the button waits for a review to fail its checks (not live, already running) before it
// answers that the review started.
const REVIEW_CHECK_MS = 100;

export async function learningViewAction({ op, name, entry, id } = {}, { review = runReview } = {}) {
  try {
    switch (op) {
      case 'review': {
        // Long (one forked turn): started here, followed through the list's refresh.
        const run = review(id);
        const early = await Promise.race([
          run.then(() => null, (e) => e),
          new Promise((r) => setTimeout(() => r(null), REVIEW_CHECK_MS).unref?.()),
        ]);
        if (early) return { error: early.message || String(early) };
        run.catch((e) => console.error(`[hooked] learning review ${id}: ${e.message || e}`));
        return { flash: 'Review started' };
      }
      case 'archive': archiveSkill(name); return { flash: 'Archived', view: '' };
      case 'restore': restoreSkill(name); return { flash: 'Restored' };
      case 'delete': deleteArchived(name); return { flash: 'Deleted', view: '' };
      case 'lock': setLocked(name, true); return { flash: 'Locked' };
      case 'unlock': setLocked(name, false); return { flash: 'Unlocked' };
      case 'revert': revertEntry(entry); return { flash: 'Reverted' };
      default: return { error: 'unknown op' };
    }
  } catch (e) {
    return { error: e.message || String(e) };
  }
}
