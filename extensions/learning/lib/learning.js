// Pure rules of the Learning extension: when a review is due, what a review may write.

// A review re-reads the whole conversation: spaced out so it stays cheap on long sessions.
export const TURN_INTERVAL = 20;   // user turns since the last review
export const TOOL_INTERVAL = 40;   // tool-calling iterations since the last review
export const MAX_ACTIONS = 3;
// The existing skills go into the prompt, so the review answers in one turn without reading files
// (each extra turn re-reads the conversation). Past this many characters, only their index does.
export const MAX_INLINE_SKILLS = 40_000;
export const MAX_BODY = 20_000;
export const MAX_DESCRIPTION = 300;
export const NAME_RE = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;

export function reviewDue(c) {
  return c.turns >= TURN_INTERVAL || c.toolIters >= TOOL_INTERVAL;
}

// The actions of a review's answer: its last ```json block (or the bare text), validated. Invalid
// entries are dropped with a reason, so one bad action does not cost the others.
export function parseReviewAnswer(text, { existing = [], locked = [] } = {}) {
  const blocks = [...String(text || '').matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
  const raw = blocks.length ? blocks[blocks.length - 1] : String(text || '');
  let parsed;
  try { parsed = JSON.parse(raw.trim()); } catch (_) { return { actions: [], rejected: [], error: 'no JSON answer' }; }
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.actions) ? parsed.actions : null;
  if (!list) return { actions: [], rejected: [], error: 'no actions array' };
  const actions = [];
  const rejected = [];
  for (const a of list.slice(0, MAX_ACTIONS)) {
    const why = actionError(a, { existing, locked });
    if (why) rejected.push({ name: a?.name || null, reason: why });
    else actions.push({ op: a.op, name: a.name, description: oneLine(a.description), body: a.body.trim(), reason: oneLine(a.reason || '') });
  }
  return { actions, rejected, error: null };
}

function actionError(a, { existing, locked }) {
  if (!a || typeof a !== 'object') return 'not an object';
  if (a.op !== 'create' && a.op !== 'update') return 'unknown op';
  if (typeof a.name !== 'string' || !NAME_RE.test(a.name)) return 'invalid name';
  if (typeof a.description !== 'string' || !a.description.trim()) return 'missing description';
  if (a.description.length > MAX_DESCRIPTION) return 'description too long';
  if (typeof a.body !== 'string' || !a.body.trim()) return 'missing body';
  if (a.body.length > MAX_BODY) return 'body too long';
  if (locked.includes(a.name)) return 'locked';
  if (a.op === 'update' && !existing.includes(a.name)) return 'no such skill';
  if (a.op === 'create' && existing.includes(a.name)) return 'already exists';
  return null;
}

const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim();

export function renderSkillMd({ name, description, body }) {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body.trim()}\n`;
}

// The existing skills as the review sees them: full text while they fit MAX_INLINE_SKILLS, then
// name and description only. `skills` carry their SKILL.md in `raw`.
export function skillsForPrompt(skills, locked = []) {
  if (!skills.length) return '(none yet)';
  let budget = MAX_INLINE_SKILLS;
  return skills.map((s) => {
    const head = `### ${s.name}${locked.includes(s.name) ? ' (locked, do not update)' : ''}`;
    const raw = String(s.raw || '').trim();
    if (raw && raw.length <= budget) {
      budget -= raw.length;
      return `${head}\n${raw}`;
    }
    return `${head}\n(${s.description || 'no description'}; full text not included)`;
  }).join('\n\n');
}

export function reviewPrompt({ skills, locked, dir, focus }) {
  const index = skillsForPrompt(skills, locked);
  return [
    '[hooked learning review] This is not a request from the user. Do not continue their task.',
    '',
    `Review the conversation above and decide whether it taught something worth keeping as a skill in hooked's learned library (${dir}). These skills are loaded into future sessions (as \`hooked-learned:<name>\` in Claude Code).`,
    '',
    'Worth keeping:',
    '- the user corrected your approach, style or format ("stop doing X", "don\'t", "remember this");',
    '- a non-obvious procedure that worked after trial and error, with the exact commands;',
    '- a trap or failed approach to avoid next time;',
    '- a convention of a tool or project the user insisted on.',
    '',
    'Not worth keeping: one-off facts of this task, what CLAUDE.md, AGENTS.md or the repo docs already say, the story of what happened, secrets, tokens or personal data.',
    '',
    'A skill covers a class of tasks: rules and steps, not a narrative. Prefer updating an existing learned skill over creating a near-duplicate. Most turns teach nothing new: an empty list is a fine answer.',
    '',
    'Existing learned skills (their full text, so you can update one without reading any file):',
    index,
    '',
    'Do not call any tool: everything you need is above, and every tool is refused. Answer in this single reply.',
    '',
    `Answer with ONLY one fenced json block, at most ${MAX_ACTIONS} actions. An update replaces the whole body, so carry over what still holds.`,
    '```json',
    '{"actions":[{"op":"create|update","name":"kebab-case-name","description":"One sentence: what it covers and when to use it.","body":"Markdown body, no frontmatter.","reason":"Why, in one line."}]}',
    '```',
    ...(focus ? ['', `The user asked for this review with this focus, which comes first: ${focus}`] : []),
  ].join('\n');
}
