/*
 * The Machines page as a declarative view (lib/view.js, api.js `view`): what the owner and anyone
 * else see, the code just created shown until closed, the owner-only actions.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-hub-view-'));
process.env.HOOKED_DATA_DIR = TMP;
fs.writeFileSync(path.join(TMP, 'settings.json'), JSON.stringify({ auth: 'off', featureFlags: { multiMachine: true } }));
const { installHubContext, hubApi } = await import('./context.mjs');
const CTX = await installHubContext();
const { machinesView, workspacesView, cheConfigView, joinCommand, ago, left } = await import('../lib/view.js');

let api, nodes;
beforeAll(async () => {
  nodes = await import('../server/nodes.js');
  api = await hubApi(CTX);
  nodes.startNodes();
});
afterAll(() => {
  nodes.stopNodes();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const OWNER = { kind: 'user', id: 'owner', scopes: ['read', 'drive', 'admin'], via: 'cookie' };
const DEVICE = { kind: 'token', id: 't1', scopes: ['read', 'drive'], via: 'bearer' };
function ev(method, pathname, { body, principal = null, ip = '10.0.0.9' } = {}) {
  const url = new URL(`http://hub.test${pathname}`);
  const init = { method, headers: { host: 'hub.test' } };
  if (body !== undefined) { init.body = JSON.stringify(body); init.headers['content-type'] = 'application/json'; }
  return { url, request: new Request(url, init), locals: { principal }, getClientAddress: () => ip };
}
const get = async (p, principal = OWNER) => (await api.view(ev('GET', `/api/hub/view?path=${encodeURIComponent(p)}`, { principal }))).json();
const act = async (body, principal = OWNER) => (await api.view(ev('POST', '/api/hub/view', { body, principal }))).json();
const all = (tree, type) => {
  const out = [];
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.type === type) out.push(n);
    for (const v of Object.values(n)) (Array.isArray(v) ? v.forEach(walk) : walk(v));
  };
  walk(tree);
  return out;
};
const labels = (tree) => all(tree, 'button').map((b) => b.label);

describe('the machines view (pure)', () => {
  const now = Date.parse('2026-12-09T12:00:00Z');
  const nodesList = [
    { id: 'mini', label: 'Mini', mode: 'tunnel', status: 'online', version: '1.2.0', crossNode: false },
    { id: 'box', mode: 'direct', status: 'offline', lastSeen: '2026-12-09T11:00:00Z' },
  ];

  it('lists the machines with their state, mode and session count', () => {
    const tree = machinesView({ nodes: nodesList, counts: { mini: 3 }, owner: false, now });
    const items = all(tree, 'list')[0].items;
    expect(items.map((i) => i.title)).toEqual(['Mini', 'box']);
    expect(items[0].subtitle).toBe('mini · tunnel (the node dials in) · v1.2.0 · connected');
    expect(items[1].subtitle).toBe('direct (the hub calls it) · last seen 1 h ago');
    expect(items[0].badges).toEqual([{ label: 'online', tone: 'ok' }, { label: '3 sessions', tone: 'muted' }]);
    expect(items[1].badges[1].label).toBe('0 sessions');
    expect(all(tree, 'section')[0].title).toBe('Machines · 1/2 online');
  });

  it('gives the owner, and only the owner, the controls', () => {
    expect(labels(machinesView({ nodes: nodesList, owner: false, now }))).toEqual([]);
    const owner = labels(machinesView({ nodes: nodesList, owner: true, drive: true, journalCount: 2, now }));
    expect(owner).toEqual(['Add a machine', 'Cross-node off', 'Hide sessions', 'Revoke', 'Hide sessions', 'Revoke', 'Cross-machine calls (2)']);
  });

  it('offers to show a hidden machine again, and badges it', () => {
    const hidden = nodesList.map((n, i) => (i === 0 ? { ...n, hidden: true } : n));
    const tree = machinesView({ nodes: hidden, owner: true, now });
    const show = all(tree, 'button').find((b) => b.label === 'Show sessions');
    expect(show.action).toMatchObject({ post: 'view', body: { op: 'hide', id: 'mini', on: false } });
    expect(all(tree, 'list')[0].items[0].badges).toEqual([{ label: 'online', tone: 'ok' }, { label: 'hidden', tone: 'warn' }]);
  });

  it('asks before granting cross-node, not before withdrawing it', () => {
    const grant = all(machinesView({ nodes: nodesList, owner: true, drive: true, now }), 'button').find((b) => b.label.startsWith('Cross-node'));
    expect(grant.action).toMatchObject({ post: 'view', body: { op: 'cross-node', id: 'mini', on: true } });
    expect(grant.action.confirm).toMatch(/reach the other machines/);
    const on = [{ ...nodesList[0], crossNode: true }];
    const withdraw = all(machinesView({ nodes: on, owner: true, drive: true, now }), 'button').find((b) => b.label.startsWith('Cross-node'));
    expect(withdraw.action).toMatchObject({ body: { on: false } });
    expect(withdraw.action.confirm).toBeUndefined();
  });

  it('shows a fresh code with the command to run, until it expires', () => {
    const fresh = [{ id: 'c1', code: 'ABCD-EFGH', label: 'Work laptop', expiresAt: '2026-12-09T12:10:00Z', hubUrl: 'https://hub.example' }];
    const tree = machinesView({ nodes: [], owner: true, fresh, now });
    const item = all(tree, 'list')[0].items[0];
    expect(item.title).toBe('Code ABCD-EFGH');
    expect(item.text).toContain('mise run hub-join https://hub.example --code ABCD-EFGH --name work-laptop');
    expect(item.actions[0].action).toEqual({ copy: 'mise run hub-join https://hub.example --code ABCD-EFGH --name work-laptop' });
    expect(all(machinesView({ nodes: [], owner: true, fresh, now: now + 11 * 60_000 }), 'list')).toEqual([]);
  });

  it('formats times and commands', () => {
    expect(ago(null)).toBe('never');
    expect(ago(now - 30_000, now)).toBe('just now');
    expect(ago(now - 3 * 86400_000, now)).toBe('3 d ago');
    expect(left('2026-12-09T12:00:30Z', now)).toBe('30 s');
    expect(left('2026-12-09T11:00:00Z', now)).toBeNull();
    expect(joinCommand({ hubUrl: 'http://h', code: 'X', label: '' })).toBe('mise run hub-join http://h --code X');
  });

  it('shows the Che workspaces and leaves out the keys the environment pins', () => {
    const ws = workspacesView({ workspaces: [{ id: 'w', label: 'repo-1', repo: 'r', phase: 'running', nodeStatus: 'online', sessionId: 's1', createdAt: now }], config: {}, canConfigure: true, now });
    expect(labels(ws)).toEqual(['Machines', 'Workspaces', 'Configure', 'New workspace', 'Open session', 'Delete']);
    const cfg = cheConfigView({ namespace: 'ns', image: 'img', pinned: ['image'] });
    const keys = all(cfg, 'form')[0].fields.map((f) => f.key);
    expect(keys).toContain('namespace');
    expect(keys).not.toContain('image');
  });
});

describe('the view route', () => {
  it('creates a code, shows it to the owner until closed, never to anyone else', async () => {
    const out = await act({ op: 'create-code', form: { label: 'Laptop' } });
    expect(out).toEqual({ view: '' });
    const tree = await get('');
    const fresh = all(tree, 'list')[0].items[0];
    expect(fresh.title).toMatch(/^Code [A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(fresh.text).toContain('--name laptop');
    expect(JSON.stringify(await get('', DEVICE))).not.toContain(fresh.title.slice(5));
    const id = fresh.key.replace('fresh-', '');
    expect(await act({ op: 'dismiss', id })).toEqual({ view: '' });
    expect(JSON.stringify(await get(''))).not.toContain(fresh.title.slice(5));
    // the code itself stays pending until cancelled
    expect(all(await get(''), 'section').map((s) => s.title)).toContain('Pending codes');
    expect(await act({ op: 'cancel-code', id })).toEqual({ flash: 'Code cancelled' });
  });

  it('refuses the owner actions to anyone else', async () => {
    for (const op of ['create-code', 'revoke', 'cancel-code', 'cross-node']) {
      expect((await act({ op, id: 'x' }, DEVICE)).error).toMatch(/owner/);
    }
    expect((await get('add', DEVICE)).children[0].title).toBe('Machines');
  });

  it('answers an unknown action and a missing machine with an error', async () => {
    expect((await act({ op: 'nope' })).error).toMatch(/unknown action/);
    expect((await act({ op: 'revoke', id: 'ghost' })).error).toBe('no such machine');
  });
});
