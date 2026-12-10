// What a panel shows of hooked's session list (GET /api/sessions). Pure, shared with the tests.

const RUNNING = new Set(['attention', 'working', 'background']);
const RESTING = new Set(['waiting', 'idle']);
// A session that went quiet longer ago than this is stale, not something to look at.
const RESTING_MS = 12 * 3600_000;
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

const needsYou = (s) => s.state === 'attention' || s.state === 'waiting' || !!(s.hasQuestion || s.hasPlan || s.hasPr);

// The sessions worth a glance, those waiting for you first, as the panel's list items.
function panelItems(sessions, meta = {}, now = Date.now()) {
  const shown = (sessions || []).filter((s) => {
    if (!s || !s.id || meta[s.id]?.archived) return false;
    if (RUNNING.has(s.state)) return true;
    if (!RESTING.has(s.state)) return false;
    const t = Date.parse(s.lastActivity || '');
    return Number.isFinite(t) && now - t < RESTING_MS;
  });
  shown.sort((a, b) => (needsYou(b) - needsYou(a)) || String(b.lastActivity || '').localeCompare(String(a.lastActivity || '')));
  return shown.slice(0, MAX_ITEMS).map((s) => ({
    id: s.id,
    title: s.title || (typeof s.lastPrompt === 'string' && s.lastPrompt.trim()) || '(untitled)',
    project: s.projectName || null,
    status: s.hasQuestion || s.hasPlan || s.hasPr ? 'attention' : s.state,
    activity: s.activity || null,
    needsYou: needsYou(s),
  }));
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
