'use strict';

const path = require('node:path');

module.exports = () => ({ tools: [
  {
    name: 'suggest_session',
    description:
      'Suggests a new session to the user for something you noticed that is off your current task: a ' +
      'bug, a misconfiguration, a flaky test, dead code, a suspicious log line, a doc that lies. hooked ' +
      'shows `title` as a button; the user decides whether to start it. Use it instead of fixing the ' +
      'thing yourself or dropping it, then carry on with your task. Skip it for anything the task ' +
      'needs, or for nitpicks.\n\n' +
      '`title` is the button label, 120 characters at most. `prompt` is the full brief, written exactly as you would write ' +
      'the first message if you were starting that session yourself: the new session starts with none ' +
      'of your context and cannot ask you. Put in it what you saw and where (file paths and lines, ' +
      'commands and their output, resource names, ids, links, error messages quoted verbatim), why it ' +
      'looks wrong, what you already ruled out, what to check or try first, and what done looks like. ' +
      'Length is fine; a vague prompt is not.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', maxLength: 120, description: 'The button label, 120 characters at most (e.g. "Sync job retries forever on 409 and floods the queue")' },
        prompt: { type: 'string', description: 'The complete first message of the new session: a self-contained, detailed brief (what, where, evidence, what to check, done when)' },
        why: { type: 'string', description: 'One line shown under the title: why it looks wrong' },
        cwd: { type: 'string', description: 'Absolute working directory of the new session (default: yours)' },
      },
      required: ['title', 'prompt'],
      additionalProperties: false,
    },
    run: (a) => {
      if (!a || typeof a.prompt !== 'string' || !a.prompt.trim()) return { error: 'prompt is required' };
      if (typeof a.title !== 'string' || !a.title.trim() || a.title.length > 120) return { error: 'title: 120 characters at most' };
      if (a.cwd != null && (typeof a.cwd !== 'string' || !path.isAbsolute(a.cwd))) return { error: `${a.cwd}: an absolute path is expected` };
      return { ok: true, data: 'Shown to the user as a session to start. Do not start it yourself; carry on with your task.' };
    },
  },
] });
