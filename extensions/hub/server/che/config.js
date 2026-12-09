/*
 * The Che controller's configuration: che.json in HOOKED_DIR (mode 0600), the environment over it
 * (the Helm chart sets the environment), and defaults.
 *
 *   { "namespace": "hooked-workspaces", "image": "ghcr.io/qjoly/hooked:latest",
 *     "hubUrl": "http://hooked.hooked.svc:4123", "idleMinutes": 60, "onIdle": "stop",
 *     "deleteAfterHours": 72, "maxWorkspaces": 5, "startMinutes": 20, "memoryLimit": "4Gi",
 *     "cpuLimit": "2", "routingClass": "che", "storage": "per-workspace", "hubId": "<random>" }
 *
 *   HOOKED_CHE_NAMESPACE, HOOKED_CHE_IMAGE, HOOKED_CHE_HUB_URL, HOOKED_CHE_MAX_WORKSPACES,
 *   HOOKED_CHE_IDLE_MINUTES   override the matching keys
 *
 * `hubId` tells this hub's workspaces from another hub's in a shared namespace (the garbage
 * collector only ever deletes its own); generated once and kept.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { core } from '../core.js';
import { validateConfig } from '../../lib/devworkspace.js';
import { isClusterServiceHost } from '../../lib/hubUrl.js';

// In hooked's data dir, where earlier versions put it.
const configFile = () => path.join(core().hookedDir, 'che.json');

const DEFAULTS = {
  namespace: '',
  image: 'ghcr.io/qjoly/hooked:latest',
  hubUrl: '',
  idleMinutes: 60,
  onIdle: 'stop',
  deleteAfterHours: 72,
  maxWorkspaces: 5,
  startMinutes: 20,
  memoryLimit: '4Gi',
  cpuLimit: '2',
  routingClass: 'che',
  storage: 'per-workspace',
};

const ENV_KEYS = {
  HOOKED_CHE_NAMESPACE: 'namespace',
  HOOKED_CHE_IMAGE: 'image',
  HOOKED_CHE_HUB_URL: 'hubUrl',
  HOOKED_CHE_MAX_WORKSPACES: 'maxWorkspaces',
  HOOKED_CHE_IDLE_MINUTES: 'idleMinutes',
};

function readFileConfig(file = configFile()) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (_) { return {}; }
}

function writeFileConfig(obj, file = configFile()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

// The stored file's valid keys (an invalid key is dropped, not fatal), plus hubId.
function storedConfig(file = configFile()) {
  const raw = readFileConfig(file);
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const r = validateConfig({ [k]: v });
    if (r.value && k in r.value) out[k] = r.value[k];
  }
  if (typeof raw.hubId === 'string' && /^[a-z0-9]{6,32}$/.test(raw.hubId)) out.hubId = raw.hubId;
  return out;
}

// The keys the environment pins (the page shows them read-only).
function envConfig(env = process.env) {
  const out = {};
  for (const [name, key] of Object.entries(ENV_KEYS)) {
    if (env[name] == null || env[name] === '') continue;
    const r = validateConfig({ [key]: env[name] });
    if (r.value && key in r.value) out[key] = r.value[key];
    else console.warn(`[hooked] che: ignoring ${name}: ${r.error}`);
  }
  return out;
}

/**
 * The effective configuration. `podNamespace` is the hub's own namespace (kube.js), the default
 * when none is set. → { ...DEFAULTS, ...file, ...env, hubId, clusterHttp, pinned: [keys from env] }
 */
function loadConfig({ env = process.env, file = configFile(), podNamespace = '' } = {}) {
  const stored = storedConfig(file);
  if (!stored.hubId) {
    stored.hubId = randomBytes(6).toString('hex');
    try { writeFileConfig({ ...readFileConfig(file), hubId: stored.hubId }, file); } catch (_) { /* next load retries */ }
  }
  const pinnedVals = envConfig(env);
  const cfg = { ...DEFAULTS, ...stored, ...pinnedVals };
  if (!cfg.namespace) cfg.namespace = podNamespace || '';
  let clusterHttp = false;
  try { const u = new URL(cfg.hubUrl); clusterHttp = u.protocol === 'http:' && isClusterServiceHost(u.hostname); } catch (_) { /* no hub URL yet */ }
  return { ...cfg, clusterHttp, pinned: Object.keys(pinnedVals) };
}

// Saves a patch from the page (validated). Keys pinned by the environment are refused.
function saveConfig(patch, { env = process.env, file = configFile() } = {}) {
  const r = validateConfig(patch);
  if (r.error) return { error: r.error };
  const pinned = Object.keys(envConfig(env)).filter((k) => k in r.value);
  if (pinned.length) return { error: `set by the environment: ${pinned.join(', ')}` };
  const current = readFileConfig(file);
  // An empty string clears a key back to its default.
  const cleared = Object.entries(patch || {}).filter(([, v]) => v === '').map(([k]) => k);
  const next = { ...current, ...r.value };
  for (const k of cleared) delete next[k];
  writeFileConfig(next, file);
  return { ok: true };
}

// Why this configuration cannot create workspaces yet, or null. `authMode`: this hooked's (off |
// login | tokens). Workspaces reach the hub's Service from inside the cluster, past any ingress in
// front of it, and run an agent on a repository: with authentication off, code there could drive
// the hub itself (and through it every machine) without credentials.
function configProblem(cfg, { authMode = 'off' } = {}) {
  if (authMode === 'off') return 'authentication is off: turn it on (Settings → Access) before creating workspaces, they reach this hub without going through its ingress';
  if (!cfg.namespace) return 'no namespace: set one (or run the hub in a pod, whose namespace is the default)';
  if (!cfg.hubUrl) return 'no hub URL: the address workspaces use to reach this hub (e.g. http://hooked.<namespace>.svc:4123)';
  try {
    const u = new URL(cfg.hubUrl);
    if (u.protocol === 'http:' && !cfg.clusterHttp && !['localhost', '127.0.0.1'].includes(u.hostname)) {
      return `hub URL ${u.origin} is plain http outside the cluster: use https, or a Service name (<svc>.<ns>.svc)`;
    }
  } catch (_) { return 'hub URL is not a URL'; }
  if (!cfg.image) return 'no workspace image';
  return null;
}

export { configFile, DEFAULTS, loadConfig, saveConfig, configProblem };
