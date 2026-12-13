/*
 * The Machines page as a declarative view (docs/extensions.md, "Desktop page"): the app renders it
 * natively, in its window and in the browser (the web build). Pure: api.js gathers the state and
 * runs the actions; these functions only turn that state into a tree.
 *
 *   ''                    the machines, their pending codes, the code just created
 *   'add'                 the form that names a new machine before its code is created
 *   'journal'             the last cross-machine calls (owner, multiMachineDrive)
 *   'workspaces'          the Eclipse Che workspaces (featureFlags.cheWorkspaces)
 *   'workspaces/new'      a new workspace: repository, branch, devfile, prompt, mode
 *   'workspaces/config'   the Che configuration (owner); keys set by the environment are left out
 */

const README = 'https://github.com/qjoly/hooked/blob/main/extensions/hub/README.md';
const CHE_README = 'https://github.com/qjoly/hooked/blob/main/extensions/hub/CHE.md';
const MODES = { tunnel: 'tunnel (the node dials in)', direct: 'direct (the hub calls it)' };
const STATUS_TONE = { online: 'ok', offline: 'muted', incompatible: 'error' };
const PHASE_TONE = { running: 'ok', starting: 'warn', launching: 'warn', failed: 'error', stopped: 'muted' };
const WS_MODES = [['', 'default'], ['acceptEdits', 'accept edits'], ['auto', 'auto'], ['plan', 'plan']];
export const CHE_CONFIG_KEYS = [
  ['namespace', 'Namespace', 'hooked-workspaces'],
  ['hubUrl', 'Hub URL (as workspaces reach it)', 'http://hooked.hooked.svc:4123'],
  ['image', 'Workspace image', 'ghcr.io/qjoly/hooked:latest'],
  ['idleMinutes', 'Idle after (minutes)', '60'],
  ['onIdle', 'When idle (stop | delete)', 'stop'],
  ['deleteAfterHours', 'Delete stopped after (hours, 0 = never)', '72'],
  ['maxWorkspaces', 'At most (workspaces)', '5'],
  ['memoryLimit', 'Memory limit', '4Gi'],
  ['cpuLimit', 'CPU limit', '2'],
];
export const CHE_NUMBER_KEYS = ['idleMinutes', 'deleteAfterHours', 'maxWorkspaces'];

const button = (label, action, extra = {}) => ({ type: 'button', label, action, ...extra });
const post = (op, id, extra = {}) => ({ post: 'view', body: { op, ...(id != null ? { id } : {}) }, ...extra });
const text = (value, extra = {}) => ({ type: 'text', value, ...extra });

// "3 min ago", "2 h ago"… from an ISO date or epoch ms; `now` is passed for the tests.
export function ago(t, now = Date.now()) {
  if (!t) return 'never';
  const ms = typeof t === 'number' ? t : Date.parse(t);
  if (!Number.isFinite(ms)) return String(t);
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

// "12 min" left before an ISO date, or null once past.
export function left(iso, now = Date.now()) {
  const s = Math.round((Date.parse(iso) - now) / 1000);
  if (!(s > 0)) return null;
  return s < 60 ? `${s} s` : `${Math.ceil(s / 60)} min`;
}

// A node id from a label, by the registry's rule (lowercase letters, digits, ".", "_", "-").
export const slug = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9._-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[^a-z0-9]+|-+$/g, '').slice(0, 63);

export const joinCommand = (f) => `mise run hub-join ${f.hubUrl} --code ${f.code}` + (slug(f.label) ? ` --name ${slug(f.label)}` : '');

// The Machines / Workspaces switch, only while Che workspaces are on.
function tabs(che, on) {
  if (!che) return [];
  return [{
    type: 'row',
    children: [
      button('Machines', { view: '' }, on === 'machines' ? { tone: 'primary' } : {}),
      button('Workspaces', { view: 'workspaces' }, on === 'workspaces' ? { tone: 'primary' } : {}),
    ],
  }];
}

/*
 * The machines page. `s`: { nodes, counts: { id → sessions }, owner, codes, fresh: [{ id, code,
 * label, expiresAt, hubUrl }], drive, che, journalCount, now }.
 */
export function machinesView(s) {
  const now = s.now ?? Date.now();
  const nodes = s.nodes || [];
  const online = nodes.filter((n) => n.status === 'online').length;
  const children = [
    ...tabs(s.che, 'machines'),
    {
      type: 'section',
      title: nodes.length ? `Machines · ${online}/${nodes.length} online` : 'Machines',
      actions: s.owner ? [button('Add a machine', { view: 'add' }, { icon: 'plus', tone: 'primary' })] : [],
    },
  ];

  for (const f of s.fresh || []) {
    const remaining = left(f.expiresAt, now);
    if (!remaining) continue;
    const cmd = joinCommand(f);
    children.push({
      type: 'list',
      items: [{
        key: 'fresh-' + f.id,
        title: `Code ${f.code}`,
        subtitle: `${f.label ? `For “${f.label}” · ` : ''}expires in ${remaining} · works once, shown only until you close it`,
        text: `On the machine to add (hooked checked out, multiMachine flag on), run:\n${cmd}`,
        badges: [{ label: 'new', tone: 'ok' }],
        actions: [
          button('Copy command', { copy: cmd }, { icon: 'copy', tone: 'primary' }),
          button('Copy code', { copy: f.code }, { icon: 'copy' }),
          button('Done', post('dismiss', f.id)),
        ],
      }],
    });
  }

  if (s.owner && s.codes?.length) {
    children.push({ type: 'section', title: 'Pending codes' });
    children.push({
      type: 'list',
      items: s.codes.map((c) => ({
        key: 'code-' + c.id,
        title: c.label || 'Unnamed machine',
        subtitle: `expires in ${left(c.expiresAt, now) || '0 s'}`,
        actions: [button('Cancel', post('cancel-code', c.id))],
      })),
    });
  }

  if (s.error) {
    children.push(text(`Could not load machines: ${s.error}`, { tone: 'error' }));
  } else if (!nodes.length) {
    children.push(text('No machine yet. This hub shows the sessions of other hooked instances next to its own.'));
    children.push(text('1. On the other machine, check out hooked and turn on the multiMachine feature flag.\n'
      + '2. Here, Add a machine gives a one-time code and the command to run there (mise run hub-join …).\n'
      + '3. It shows up on this page once it connects; its sessions join the list, badged with its name.', { tone: 'muted' }));
    if (!s.owner) children.push(text('Adding machines needs the signed-in owner (or, with auth off, this machine\'s own app).', { tone: 'muted' }));
    children.push({ type: 'row', children: [button('Hub README', { open: { url: README } })] });
  } else {
    if (s.owner && s.codes?.length) children.push({ type: 'section', title: 'Machines' });
    children.push({
      type: 'list',
      items: nodes.map((n) => {
        const st = n.status || 'offline';
        const count = s.counts?.[n.id] || 0;
        const meta = [
          n.label && n.label !== n.id ? n.id : null,
          MODES[n.mode] || n.mode || null,
          n.version ? `v${n.version}` : null,
          n.owner === 'che' ? 'Che workspace' : null,
          st === 'online' ? 'connected' : `last seen ${ago(n.lastSeen, now)}`,
        ].filter(Boolean).join(' · ');
        const actions = [];
        if (s.owner && n.mode === 'tunnel' && typeof n.crossNode === 'boolean') {
          actions.push(button(`Cross-node ${n.crossNode ? 'on' : 'off'}`, post('cross-node', n.id, {
            body: { op: 'cross-node', id: n.id, on: !n.crossNode },
            ...(n.crossNode ? {} : { confirm: `Let the agents of “${n.label || n.id}” reach the other machines (list them, read and drive their sessions through this hub)? Each machine's own rules still apply.` }),
          }), n.crossNode ? { tone: 'primary' } : {}));
        }
        if (s.owner) {
          actions.push(button(n.hidden ? 'Show sessions' : 'Hide sessions', post('hide', n.id, {
            body: { op: 'hide', id: n.id, on: !n.hidden },
          }), n.hidden ? { tone: 'primary' } : {}));
        }
        if (s.owner) {
          actions.push(button('Revoke', post('revoke', n.id, {
            confirm: `Revoke the machine “${n.label || n.id}”? Its connection closes, its token stops working, and its sessions leave the list. It can be enrolled again with a new code.`,
          }), { tone: 'danger', icon: 'trash' }));
        }
        return {
          key: 'node-' + n.id,
          title: n.label || n.id,
          subtitle: meta,
          badges: [
            { label: st, tone: STATUS_TONE[st] || 'muted' },
            n.hidden ? { label: 'hidden', tone: 'warn' } : { label: `${count} session${count === 1 ? '' : 's'}`, tone: 'muted' },
          ],
          actions,
        };
      }),
    });
  }

  if (s.owner && s.drive && s.journalCount != null) {
    children.push({
      type: 'row',
      children: [button(`Cross-machine calls (${s.journalCount}${s.journalCount >= 100 ? '+' : ''})`, { view: 'journal' })],
    });
  }
  if (!nodes.length || s.drive === false) {
    children.push(text('Remote sessions are read-only until the multiMachineDrive feature flag is on.', { tone: 'muted' }));
  }
  return { type: 'column', refresh: 5, children };
}

export function addView() {
  return {
    type: 'column',
    children: [
      { type: 'section', title: 'Add a machine', actions: [button('Cancel', { view: '' })] },
      {
        type: 'form',
        id: 'add',
        fields: [{ type: 'text', key: 'label', label: 'Name', value: '', hint: 'To recognise the machine, e.g. Work laptop (optional). A one-time code lets it join this hub.' }],
        submit: button('Create code', post('create-code'), { tone: 'primary' }),
      },
    ],
  };
}

export function journalView(entries, now = Date.now()) {
  return {
    type: 'column',
    refresh: 10,
    children: [
      { type: 'section', title: 'Cross-machine calls', actions: [button('Back', { view: '' })] },
      text('Calls made by agent tools from one machine to another through this hub: who, where, what, and the answer\'s status. Never the content (prompts, replies). Kept in memory, emptied by a restart.', { tone: 'muted' }),
      entries.length
        ? {
          type: 'list',
          items: entries.map((j, i) => ({
            key: 'j' + i,
            title: `${j.caller} → ${j.machine}`,
            subtitle: ago(j.at, now),
            text: `${j.method} ${j.path}`,
            badges: [{ label: String(j.status), tone: j.status >= 400 ? 'error' : 'ok', mono: true }],
          })),
        }
        : { type: 'empty', text: 'No call yet.' },
    ],
  };
}

/*
 * The workspaces page. `s`: { workspaces, config, canConfigure, error, now }.
 */
export function workspacesView(s) {
  const now = s.now ?? Date.now();
  const ws = s.workspaces || [];
  const children = [
    ...tabs(true, 'workspaces'),
    {
      type: 'section',
      title: `Workspaces${s.workspaces ? ` · ${ws.length}` : ''}`,
      actions: [
        ...(s.canConfigure ? [button('Configure', { view: 'workspaces/config' }, { icon: 'settings' })] : []),
        ...(s.config?.problem ? [] : [button('New workspace', { view: 'workspaces/new' }, { icon: 'plus', tone: 'primary' })]),
      ],
    },
  ];
  if (s.config?.problem) {
    children.push(text(`Not ready: ${s.config.problem}.`, { tone: 'warn' }));
    children.push({ type: 'row', children: [button('Chart values and RBAC (CHE.md)', { open: { url: CHE_README } })] });
  }
  if (s.error) children.push(text(s.error, { tone: 'error' }));
  if (s.workspaces && !ws.length) {
    children.push({ type: 'empty', text: 'No workspace yet. New workspace runs a session in a fresh Eclipse Che workspace, then deletes or stops it when it goes idle.' });
  } else if (ws.length) {
    children.push({
      type: 'list',
      items: ws.map((w) => ({
        key: 'ws-' + w.id,
        title: w.label,
        subtitle: [w.repo, w.branch, `created ${ago(w.createdAt, now)}`, w.lastActiveAt ? `active ${ago(w.lastActiveAt, now)}` : null].filter(Boolean).join(' · '),
        text: w.message || '',
        badges: [{ label: w.phase, tone: PHASE_TONE[w.phase] || 'muted' }],
        actions: [
          ...(w.sessionId && w.nodeStatus === 'online' ? [button('Open session', { open: { session: w.sessionId } })] : []),
          button('Delete', post('ws-delete', w.id, {
            confirm: `Delete the workspace “${w.label}”? Its DevWorkspace, volume and session are deleted, and its machine is revoked.`,
          }), { tone: 'danger' }),
        ],
      })),
    });
  }
  return { type: 'column', refresh: 5, children };
}

export function newWorkspaceView(config) {
  return {
    type: 'column',
    children: [
      { type: 'section', title: 'New workspace', actions: [button('Cancel', { view: 'workspaces' })] },
      text(`A fresh workspace clones the repository, starts hooked, joins this hub as a machine and runs your prompt there. It stops after ${config?.idleMinutes ?? 60} minutes without activity.`, { tone: 'muted' }),
      {
        type: 'form',
        id: 'ws',
        fields: [
          { type: 'text', key: 'repo', label: 'Repository', value: '', mono: true, hint: 'https://github.com/org/repo.git' },
          { type: 'text', key: 'branch', label: 'Branch', value: '', hint: 'Empty: the default branch' },
          { type: 'text', key: 'devfile', label: 'Devfile (optional)', value: '', hint: 'https://…/devfile.yaml' },
          { type: 'textarea', key: 'prompt', label: 'Prompt', value: '' },
          { type: 'select', key: 'mode', label: 'Permission mode', value: '', options: WS_MODES.map(([value, label]) => ({ value, label })) },
        ],
        submit: button('Create and launch', post('ws-create'), { tone: 'primary' }),
      },
    ],
  };
}

export function cheConfigView(config) {
  const pinned = new Set(config?.pinned || []);
  const editable = CHE_CONFIG_KEYS.filter(([k]) => !pinned.has(k));
  const fixed = CHE_CONFIG_KEYS.filter(([k]) => pinned.has(k));
  return {
    type: 'column',
    children: [
      { type: 'section', title: 'Che configuration', actions: [button('Cancel', { view: 'workspaces' })] },
      ...(fixed.length
        ? [text('Set by the environment: ' + fixed.map(([k, label]) => `${label} = ${config?.[k] ?? ''}`).join(' · '), { tone: 'muted' })]
        : []),
      {
        type: 'form',
        id: 'che',
        fields: editable.map(([k, label, hint]) => ({
          type: CHE_NUMBER_KEYS.includes(k) ? 'number' : 'text', key: k, label, value: config?.[k] ?? '', hint,
        })),
        submit: button('Save', post('che-config'), { tone: 'primary' }),
      },
    ],
  };
}
