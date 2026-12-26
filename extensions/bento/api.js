/*
 * /api/bento routes.
 *   view     the page (lib/view.js): GET ?path=, POST { op, agent?, session?, form } from its buttons.
 *   run      POST a claimed session to run here: { url, key, workspace, claimed, project, externalBase }.
 *            What a hub sends to the machine it picked, through /n/<machine>/api/bento/run; the node
 *            extension counts it as a launch (allow.launch).
 *   issue    POST { launchKey } → the issue of the session's run (the bento_issue tool).
 *   comment  POST { launchKey, body } → a comment on it, as the agent (the bento_comment tool).
 * The issue and comment routes are POSTs so that a hub, which reads any GET of its machines, never
 * reaches them.
 */
import {
  useBentoContext, bentoUrl, readAgents, addAgent, changeAgent, removeAgent, machines, machineFor, listSessions,
  startSession, runSession, readIssue, writeComment,
} from './server/bento.js';
import { listView, addView, editView, startView } from './lib/view.js';

async function view(path) {
  const [page, agentId, sessionId] = String(path || '').split('/');
  const list = machines();
  const agent = readAgents().find((a) => a.id === agentId);
  if (page === 'add') return addView({ machines: list });
  if (page === 'edit' && agent) return editView({ agent, machines: list });
  if (page === 'start' && agent) {
    const found = (await listSessions()).find((x) => x.agent.id === agent.id);
    const item = found?.sessions.find((s) => s.session.id === sessionId && s.session.status === 'pending');
    if (item) return startView({ agent, item, machines: list, machine: machineFor(item.session, agent, list) });
  }
  return listView({ url: bentoUrl(), agents: await listSessions(), machines: list });
}

async function viewAction(ctx, request, { op, agent, session, form = {} }) {
  try {
    if (op === 'add') {
      const a = await addAgent(form);
      return { flash: `Added ${a.name}`, view: '' };
    }
    if (op === 'edit') { changeAgent(agent, form); return { flash: 'Saved', view: '' }; }
    if (op === 'remove') { removeAgent(agent); return { flash: 'Removed', view: '' }; }
    if (op === 'start') {
      const { machine } = await startSession({ agentId: agent, session, machine: form.machine, project: form.project }, ctx.publicOrigin(request));
      return { flash: `Started on ${machine.label}: Open it from its line`, view: '' };
    }
    return { error: 'unknown op' };
  } catch (e) {
    return { error: e.message || String(e) };
  }
}

export default (ctx) => {
  useBentoContext(ctx);
  const body = async (request) => (await ctx.readJson(request)) || {};
  const fail = (e) => ctx.fail(e.code === 400 || e.status === 400 ? 400 : 502, e.message || String(e));
  return {
    view: {
      GET: async (request) => ctx.json(await view(new URL(request.url).searchParams.get('path'))),
      POST: async (request) => ctx.json(await viewAction(ctx, request, await body(request))),
    },
    run: {
      async POST(request) {
        try { return ctx.ok({ sessionId: await runSession(await body(request)) }); } catch (e) { return fail(e); }
      },
    },
    issue: {
      async POST(request) {
        try { return ctx.ok({ issue: await readIssue((await body(request)).launchKey) }); } catch (e) { return fail(e); }
      },
    },
    comment: {
      async POST(request) {
        const { launchKey, body: text } = await body(request);
        try { return ctx.ok({ comment: await writeComment(launchKey, text) }); } catch (e) { return fail(e); }
      },
    },
  };
};
