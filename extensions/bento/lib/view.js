/*
 * The Bento page as a declarative view (docs/extensions.md, "Desktop page"). Pure: api.js hands it
 * the agents, their sessions from Bento and the machines.
 *   ''                         the agents and their open sessions (Start on a pending one, Open on a running one)
 *   'add'                      the form adding an agent by its key
 *   'edit/<agent>'             an agent's default machine and project
 *   'start/<agent>/<session>'  where to start a pending session: the machine and the project
 */
import { fits } from './protocol.js';

const button = (label, action, extra = {}) => ({ type: 'button', label, action, ...extra });
const post = (body, extra = {}) => ({ post: 'view', body, ...extra });
const back = button('Cancel', { view: '' });

const STATUS_TONE = { pending: 'warn', running: 'ok', waiting: 'error' };

const machineOptions = (machines) => machines.filter((m) => m.online).map((m) => ({ value: m.id, label: m.label }));
const machineLabel = (machines, id) => machines.find((m) => m.id === id)?.label || id;

function sessionItem(agent, { session, issue }) {
  const pending = session.status === 'pending';
  const badges = [
    { label: session.status, tone: STATUS_TONE[session.status] || 'muted' },
    ...(session.runs_on || []).map((l) => ({ label: l, tone: 'muted', mono: true })),
    ...(session.runner ? [{ label: session.runner, tone: 'muted', mono: true }] : []),
  ];
  const actions = pending
    ? [button('Start', { view: `start/${agent.id}/${session.id}` }, { icon: 'play', tone: 'primary' })]
    : session.external_url ? [button('Open', { open: { url: session.external_url } })] : [];
  return {
    key: session.id,
    title: `${issue.identifier} · ${issue.title}`,
    subtitle: session.waiting_for ? `Waiting for: ${session.waiting_for}` : '',
    badges,
    actions,
  };
}

export function listView({ url, agents, machines }) {
  const children = [{
    type: 'section',
    title: 'Bento',
    actions: [button('Add an agent', { view: 'add' }, { icon: 'plus', tone: 'primary' })],
  }];
  if (!url) children.push({ type: 'text', value: 'Set the Bento URL first: Settings → Extensions → Bento.', tone: 'warn' });
  if (!agents.length) {
    children.push({ type: 'empty', text: 'No agent yet. Add one with its key, from Bento\'s Settings → Agents: its sessions then show here, to start in hooked.' });
  }
  for (const { agent, sessions, error } of agents) {
    children.push({
      type: 'section',
      title: `${agent.name} · ${agent.workspaceName}`,
      actions: [
        button('Edit', { view: `edit/${agent.id}` }),
        button('Remove', post({ op: 'remove', agent: agent.id }, { confirm: `Remove ${agent.name} from this hooked?` }), { tone: 'danger' }),
      ],
    });
    children.push({ type: 'text', value: `Runs on ${machineLabel(machines, agent.machine)}${agent.project ? ' · ' + agent.project : ''}`, tone: 'muted' });
    if (error) children.push({ type: 'text', value: error, tone: 'error' });
    else if (!sessions.length) children.push({ type: 'empty', text: 'No session open. Assign an issue to this agent in Bento, or launch it there.' });
    else children.push({ type: 'list', items: sessions.map((s) => sessionItem(agent, s)) });
  }
  return { type: 'column', refresh: 10, children };
}

export function addView({ machines }) {
  return {
    type: 'column',
    children: [
      { type: 'section', title: 'Add an agent', actions: [back] },
      {
        type: 'form',
        id: 'agent',
        fields: [
          { type: 'text', key: 'key', label: 'API key', value: '', mono: true, hint: 'Shown once when the agent is made, in Bento\'s Settings → Agents. Kept in this hooked\'s data, never in its settings.' },
          { type: 'select', key: 'machine', label: 'Default machine', value: 'local', options: machineOptions(machines) },
          { type: 'text', key: 'project', label: 'Project', value: '', mono: true, hint: 'The repository its sessions run in, on that machine: each gets a worktree named after its issue. Empty: hooked\'s default folder.' },
        ],
        submit: button('Add', post({ op: 'add' }), { tone: 'primary' }),
      },
    ],
  };
}

export function editView({ agent, machines }) {
  return {
    type: 'column',
    children: [
      { type: 'section', title: `${agent.name} · ${agent.workspaceName}`, actions: [back] },
      {
        type: 'form',
        id: 'agent',
        fields: [
          { type: 'select', key: 'machine', label: 'Default machine', value: agent.machine, options: machineOptions(machines) },
          { type: 'text', key: 'project', label: 'Project', value: agent.project || '', mono: true },
        ],
        submit: button('Save', post({ op: 'edit', agent: agent.id }), { tone: 'primary' }),
      },
    ],
  };
}

export function startView({ agent, item, machines, machine }) {
  const { session, issue } = item;
  const options = machines.filter((m) => m.online && fits(session, m.runner)).map((m) => ({ value: m.id, label: m.label }));
  return {
    type: 'column',
    children: [
      { type: 'section', title: `Start ${issue.identifier}`, actions: [back] },
      { type: 'text', value: issue.title },
      options.length
        ? {
          type: 'form',
          id: 'start',
          fields: [
            { type: 'select', key: 'machine', label: 'Machine', value: machine?.id || options[0].value, options },
            { type: 'text', key: 'project', label: 'Project', value: agent.project || '', mono: true, hint: 'On that machine. A worktree named after the issue is made in it.' },
          ],
          submit: button('Start', post({ op: 'start', agent: agent.id, session: session.id }), { tone: 'primary', icon: 'play' }),
        }
        : { type: 'empty', text: `No machine online matches what this session runs on: ${(session.runs_on || []).join(', ')}.` },
    ],
  };
}
