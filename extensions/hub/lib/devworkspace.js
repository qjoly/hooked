/*
 * Pure pieces of the Che controller: the request a user makes (validated), the DevWorkspace it
 * becomes, and what the DevWorkspace's status says. No I/O: shared by the server and the tests.
 *
 * The workspace reaches the hub like any other machine, through the tunnel: its hooked starts with
 * HOOKED_HUB_URL and a ONE-TIME enrolment code bound to its node id (HOOKED_HUB_ENROLL_CODE), and
 * the image's entrypoint runs `hub-join` before starting hooked (deploy/container/entrypoint.sh).
 * The code sits in the DevWorkspace spec in clear, which is why it is single use, short-lived and
 * only enrolls that one node id: once the workspace has used it, it opens nothing.
 *
 * (A per-workspace Secret mount is not portable: the DevWorkspace Operator mounts Secrets into
 * every workspace of the namespace, and pod/container overrides cannot add a volume mount.)
 */

const API_VERSION = 'workspace.devfile.io/v1alpha2';
const LABEL_MANAGED = 'app.kubernetes.io/managed-by';
const LABEL_HUB = 'hooked.dev/hub';
const LABEL_WORKSPACE = 'hooked.dev/workspace';

const BRANCH_RE = /^[A-Za-z0-9._\/-]{1,200}$/;
const MODES = ['default', 'acceptEdits', 'auto', 'plan', 'dontAsk'];
const MODEL_RE = /^[A-Za-z0-9._:\/\[\]-]{1,100}$/;
const PROVIDER_RE = /^[a-z0-9_-]{1,40}$/;
const QUANTITY_RE = /^[0-9]+(\.[0-9]+)?(m|Ki|Mi|Gi|Ti|k|M|G|T)?$/;
const STORAGE = ['per-workspace', 'per-user', 'ephemeral'];

// A git remote a workspace may clone: https, or ssh (git@host:path / ssh://). No credentials in
// the URL (they would sit in the DevWorkspace in clear), no local paths.
function repoProblem(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return 'a repository URL is required';
  const s = raw.trim();
  if (s.length > 500) return 'repository URL too long';
  if (/^git@[A-Za-z0-9.-]+:[A-Za-z0-9._\/~-]+$/.test(s)) return null;
  let u;
  try { u = new URL(s); } catch (_) { return `"${s}" is not a git URL (https://… or git@host:path)`; }
  if (!['https:', 'ssh:'].includes(u.protocol)) return `${u.protocol} repositories are not supported (https:// or ssh://)`;
  if (u.password || (u.protocol === 'https:' && u.username)) return 'the repository URL must not carry credentials';
  if (u.search || u.hash) return 'the repository URL must not carry a query or a fragment';
  return null;
}

// The project (folder under /projects) a repository clones into: its last path segment.
function projectName(repo) {
  const last = String(repo).trim().replace(/\/+$/, '').replace(/\.git$/, '').split(/[\/:]/).pop() || 'project';
  const name = last.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return /^[a-z]/.test(name) ? name : 'p-' + (name || 'project');
}

/**
 * A request to start a workspace, validated. → { value } | { error }.
 *   { repo, branch?, devfile?, prompt, model?, provider?, mode?, label? }
 */
function validateRequest(raw) {
  const b = raw && typeof raw === 'object' ? raw : {};
  const rp = repoProblem(b.repo);
  if (rp) return { error: rp };
  const value = { repo: b.repo.trim(), project: projectName(b.repo) };
  if (b.branch != null && b.branch !== '') {
    if (typeof b.branch !== 'string' || !BRANCH_RE.test(b.branch) || b.branch.includes('..')) return { error: 'invalid branch name' };
    value.branch = b.branch;
  }
  if (b.devfile != null && b.devfile !== '') {
    let u;
    try { u = new URL(String(b.devfile)); } catch (_) { return { error: 'devfile must be an https URL' }; }
    if (u.protocol !== 'https:' || u.username || u.password) return { error: 'devfile must be an https URL without credentials' };
    value.devfile = u.toString();
  }
  if (typeof b.prompt !== 'string' || !b.prompt.trim()) return { error: 'a prompt is required (the first message of the session)' };
  if (b.prompt.length > 100_000) return { error: 'prompt too long' };
  value.prompt = b.prompt;
  if (b.model) { if (typeof b.model !== 'string' || !MODEL_RE.test(b.model)) return { error: 'invalid model' }; value.model = b.model; }
  if (b.provider) { if (typeof b.provider !== 'string' || !PROVIDER_RE.test(b.provider)) return { error: 'invalid provider' }; value.provider = b.provider; }
  if (b.mode) {
    // bypassPermissions is never asked of a workspace: the node is enrolled without that allow.
    if (!MODES.includes(b.mode)) return { error: `mode must be one of ${MODES.join(', ')}` };
    value.mode = b.mode;
  }
  if (typeof b.label === 'string' && b.label.trim()) value.label = b.label.trim().slice(0, 60);
  return { value };
}

const defaultLabel = (req) => `${req.project}${req.branch ? '@' + req.branch : ''}`;

// A Kubernetes label value: 63 characters at most, alphanumerics at both ends.
const labelValue = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9._-]/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '').slice(0, 63) || 'x';

const selectorFor = (hubId) => `${LABEL_MANAGED}=hooked,${LABEL_HUB}=${labelValue(hubId)}`;

/**
 * The DevWorkspace for a request.
 *   ws:   { id, name, nodeId, code, ...validated request }
 *   cfg:  the controller's config (server/config.js: image, hubUrl, hubId, routingClass, storage,
 *         memoryLimit, cpuLimit, clusterHttp)
 */
function buildDevWorkspace(ws, cfg) {
  const env = [
    // Everything hooked and Claude keep (transcripts, hub.json, the token) lives on the projects
    // volume: it survives a stop and start of the workspace with per-workspace storage.
    { name: 'HOME', value: '/projects/.home' },
    { name: 'HOST', value: '127.0.0.1' },
    // The folder a launch without `cwd` runs in (server/settings.js: workspaceDir): the clone. The
    // hub launches the session there without naming a path of the workspace's filesystem.
    { name: 'HOOKED_WORKSPACE_DIR', value: `/projects/${ws.project}` },
    { name: 'HOOKED_HUB_URL', value: cfg.hubUrl },
    { name: 'HOOKED_NODE_ID', value: ws.nodeId },
    { name: 'HOOKED_NODE_LABEL', value: ws.label || defaultLabel(ws) },
    { name: 'HOOKED_HUB_ENROLL_CODE', value: ws.code },
    // What the hub may do on this machine: launch the session it was created for. Never the
    // terminal, commands, or bypass mode.
    { name: 'HOOKED_HUB_ALLOW', value: 'launch' },
  ];
  if (cfg.clusterHttp) env.push({ name: 'HOOKED_HUB_CLUSTER_HTTP', value: '1' });
  const project = { name: ws.project, git: { remotes: { origin: ws.repo } } };
  if (ws.branch) project.git.checkoutFrom = { revision: ws.branch };
  const container = { image: cfg.image, mountSources: true, sourceMapping: '/projects', env };
  if (cfg.memoryLimit) container.memoryLimit = cfg.memoryLimit;
  if (cfg.cpuLimit) container.cpuLimit = cfg.cpuLimit;
  const template = {
    attributes: { 'controller.devfile.io/storage-type': cfg.storage || 'per-workspace' },
    projects: [project],
    components: [{ name: 'hooked', container }],
  };
  if (ws.devfile) template.parent = { uri: ws.devfile };
  return {
    apiVersion: API_VERSION,
    kind: 'DevWorkspace',
    metadata: {
      name: ws.name,
      labels: { [LABEL_MANAGED]: 'hooked', [LABEL_HUB]: labelValue(cfg.hubId), [LABEL_WORKSPACE]: ws.id },
      annotations: {
        'hooked.dev/repo': ws.repo,
        ...(ws.branch ? { 'hooked.dev/branch': ws.branch } : {}),
        'hooked.dev/node': ws.nodeId,
      },
    },
    spec: { started: true, routingClass: cfg.routingClass || 'che', template },
  };
}

// What a DevWorkspace's status says, in the controller's words.
//   → { phase: 'starting'|'running'|'stopping'|'stopped'|'failed', message }
function workspacePhase(dw) {
  const st = dw && dw.status ? dw.status : {};
  const p = String(st.phase || '').toLowerCase();
  const message = st.message || '';
  if (p === 'running') return { phase: 'running', message };
  if (p === 'failed' || p === 'error') return { phase: 'failed', message: message || 'the workspace failed to start' };
  if (p === 'stopping') return { phase: 'stopping', message };
  if (p === 'stopped') return { phase: 'stopped', message };
  return { phase: 'starting', message };
}

// Config values as the controller accepts them (che.json, env, the API). → { value } | { error }.
function validateConfig(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const v = {};
  if (o.namespace != null && o.namespace !== '') {
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(o.namespace)) return { error: 'invalid namespace' };
    v.namespace = o.namespace;
  }
  if (o.image != null && o.image !== '') {
    if (typeof o.image !== 'string' || !/^[A-Za-z0-9._\/:@-]{1,300}$/.test(o.image)) return { error: 'invalid image' };
    v.image = o.image;
  }
  if (o.hubUrl != null && o.hubUrl !== '') {
    let u;
    try { u = new URL(String(o.hubUrl)); } catch (_) { return { error: 'hubUrl must be a URL' }; }
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) return { error: 'hubUrl must be a plain http(s) URL' };
    v.hubUrl = (u.origin + u.pathname).replace(/\/+$/, '');
  }
  for (const k of ['memoryLimit', 'cpuLimit']) {
    if (o[k] != null && o[k] !== '') {
      if (typeof o[k] !== 'string' || !QUANTITY_RE.test(o[k])) return { error: `invalid ${k}` };
      v[k] = o[k];
    }
  }
  if (o.routingClass != null && o.routingClass !== '') {
    if (!/^[a-z0-9-]{1,40}$/.test(o.routingClass)) return { error: 'invalid routingClass' };
    v.routingClass = o.routingClass;
  }
  if (o.storage != null && o.storage !== '') {
    if (!STORAGE.includes(o.storage)) return { error: `storage must be one of ${STORAGE.join(', ')}` };
    v.storage = o.storage;
  }
  const ints = { idleMinutes: [5, 7 * 24 * 60], maxWorkspaces: [1, 50], startMinutes: [2, 60], deleteAfterHours: [0, 24 * 90] };
  for (const [k, [min, max]] of Object.entries(ints)) {
    if (o[k] == null || o[k] === '') continue;
    const n = Number(o[k]);
    if (!Number.isInteger(n) || n < min || n > max) return { error: `${k} must be an integer between ${min} and ${max}` };
    v[k] = n;
  }
  if (o.onIdle != null && o.onIdle !== '') {
    if (!['stop', 'delete'].includes(o.onIdle)) return { error: 'onIdle must be "stop" or "delete"' };
    v.onIdle = o.onIdle;
  }
  return { value: v };
}

export {
  API_VERSION, LABEL_MANAGED, LABEL_HUB, LABEL_WORKSPACE,
  repoProblem, projectName, validateRequest, defaultLabel, labelValue, selectorFor, buildDevWorkspace, workspacePhase, validateConfig,
};
