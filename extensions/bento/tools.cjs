/*
 * The Bento extension's agent tools: a session that runs a Bento issue reads it and writes on it,
 * as the agent whose session it is (the run's key stays in hooked, the session only holds its
 * launch key). Their descriptions are part of every session's prompt prefix: changing a byte
 * changes it.
 */
'use strict';

module.exports = ({ httpRequest }) => ({ tools: [
  {
    name: 'bento_issue',
    description: 'Reads the Bento issue this session works on: its identifier, title, description, state and priority. Only in a session started from Bento.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => {
      if (!process.env.HOOKED_LAUNCH_KEY) return { error: 'this session is not driven by hooked' };
      return httpRequest('POST', '/api/bento/issue', { launchKey: process.env.HOOKED_LAUNCH_KEY });
    },
  },
  {
    name: 'bento_comment',
    description: 'Writes a comment on the Bento issue this session works on, as its agent: progress, a question for the people on it, or what was done. Markdown. Only in a session started from Bento.',
    inputSchema: {
      type: 'object',
      properties: { body: { type: 'string', description: 'The comment, in Markdown (10,000 characters at most)' } },
      required: ['body'],
      additionalProperties: false,
    },
    run: (a) => {
      if (!process.env.HOOKED_LAUNCH_KEY) return { error: 'this session is not driven by hooked' };
      return httpRequest('POST', '/api/bento/comment', { launchKey: process.env.HOOKED_LAUNCH_KEY, body: a.body });
    },
  },
] });
