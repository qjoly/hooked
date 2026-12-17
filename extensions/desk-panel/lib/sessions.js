// What a panel shows of hooked's session list (GET /api/sessions). Pure, shared with the tests.

const RUNNING = new Set(['attention', 'working', 'background']);
const RESTING = new Set(['waiting', 'idle']);
const ENDED = new Set(['ended', 'past']);
// A quiet or finished session stays on the list for a day after its last activity.
const RECENT_MS = 24 * 3600_000;
const MAX_ITEMS = 12;

// "192.168.0.238", "tablet:4124", "http://tablet" → the panel's socket URL, or null.
function panelSocketUrl(input) {
  const text = String(input || '').trim();
  if (!text) return null;
  let url;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `ws://${text}`);
  } catch (_) {
    return null;
  }
  if (!['ws:', 'wss:', 'http:', 'https:'].includes(url.protocol)) return null;
  const secure = url.protocol === 'wss:' || url.protocol === 'https:';
  return `${secure ? 'wss' : 'ws'}://${url.hostname}:${url.port || 4124}/v1/ws`;
}

const ended = (s) => ENDED.has(s.state);
// A finished session is shown for the record, never as waiting for you.
const needsYou = (s) => !ended(s) && (s.state === 'attention' || s.state === 'waiting' || !!(s.hasQuestion || s.hasPlan || s.hasPr));

// The sessions worth a glance, those waiting for you first and finished ones last, as the panel's list items.
function panelItems(sessions, meta = {}, now = Date.now()) {
  const shown = (sessions || []).filter((s) => {
    if (!s || !s.id || meta[s.id]?.archived) return false;
    if (RUNNING.has(s.state)) return true;
    if (!RESTING.has(s.state) && !ended(s)) return false;
    const t = Date.parse(s.lastActivity || '');
    return Number.isFinite(t) && now - t < RECENT_MS;
  });
  shown.sort((a, b) => (needsYou(b) - needsYou(a)) || (ended(a) - ended(b))
    || String(b.lastActivity || '').localeCompare(String(a.lastActivity || '')));
  return shown.slice(0, MAX_ITEMS).map((s) => ({
    id: s.id,
    title: s.title || (typeof s.lastPrompt === 'string' && s.lastPrompt.trim()) || '(untitled)',
    project: s.projectName || null,
    status: ended(s) ? 'ended' : s.hasQuestion || s.hasPlan || s.hasPr ? 'attention' : s.state,
    activity: s.activity || null,
    needsYou: needsYou(s),
    more: sessionMore(s, now),
  }));
}

// /api/sessions cuts these texts at 160 and 240 characters.
const PROMPT_MAX = 160;
const REPLY_MAX = 240;

const clip = (text, max) => {
  const t = typeof text === 'string' ? text.trim() : '';
  return t.length >= max ? `${t}…` : t;
};

function ago(iso, now) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return null;
  const m = Math.max(0, Math.floor((now - t) / 60_000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  if (m < 1440) return `${Math.floor(m / 60)} h ago`;
  return `${Math.floor(m / 1440)} d ago`;
}

// "claude-opus-5-5" → "Opus 5.5"; other engines keep their model id without the provider.
function modelName(s) {
  const raw = String(s.model || s.modelRef || '');
  const m = raw.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-|$)/);
  if (m) return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
  return raw.split('/').pop() || null;
}

// What a tap on a session shows on the panel (Sipboard's `more`): where it stands, what it waits
// for, the last exchange and a few numbers.
function sessionMore(s, now) {
  const blocks = [];
  const question = s.question?.questions?.[0]?.question;
  if (question) blocks.push({ label: 'Question', text: question });
  else if (s.hasPlan) blocks.push({ label: 'Plan', text: 'A plan waits for your approval.' });
  if (s.hasPr) blocks.push({ label: 'Pull request', text: s.pr?.title || 'A pull request waits for your approval.' });
  const jobs = (s.bgJobs || []).map((j) => ({
    title: j.label || j.kind,
    subtitle: [j.kind, ago(j.startedAt, now) && `started ${ago(j.startedAt, now)}`].filter(Boolean).join(' · '),
    status: 'running',
  }));
  if (jobs.length) blocks.push({ label: 'Background', items: jobs });
  const asked = clip(s.lastPrompt, PROMPT_MAX);
  if (asked) blocks.push({ label: 'You asked', text: asked });
  const reply = clip(s.lastReply, REPLY_MAX);
  if (reply && !question) blocks.push({ label: 'Last reply', text: reply });

  const model = modelName(s);
  const context = s.lastUsage?.contextTokens;
  const facts = [
    model && { label: 'Model', value: s.effort ? `${model} · ${s.effort}` : model },
    Number.isFinite(s.cost) && s.cost > 0 && { label: 'Cost', value: `$${s.cost.toFixed(2)}` },
    Number.isFinite(context) && context > 0 && { label: 'Context', value: `${Math.round(context / 1000)}k tokens` },
    ago(s.startTs, now) && { label: 'Started', value: ago(s.startTs, now) },
    s.userPrompts > 0 && { label: 'Prompts', value: String(s.userPrompts) },
  ].filter(Boolean);

  const todo = s.todo?.total > 0 ? s.todo : null;
  return {
    subtitle: [s.projectName, s.gitBranch && s.gitBranch !== 'HEAD' ? s.gitBranch : null].filter(Boolean).join(' · ') || undefined,
    ...(todo && { progress: { done: todo.done, total: todo.total, label: todo.current || (todo.done === todo.total ? 'All done' : 'Tasks') } }),
    blocks,
    facts,
  };
}

// The `sessions` state the panel draws: a count of what waits for you over the list.
function panelState(items) {
  return { value: items.filter((i) => i.needsYou).length, label: 'Waiting for you', items };
}

// Items that started needing you since `before` (ids of those that already did).
function newlyWaiting(before, items) {
  return items.filter((i) => i.needsYou && !before.has(i.id));
}

export { panelSocketUrl, panelItems, panelState, newlyWaiting };
