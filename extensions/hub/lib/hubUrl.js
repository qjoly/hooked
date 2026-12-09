/*
 * Pure rules shared by the node module (server/config.js) and the enrollment scripts
 * (scripts/hub-*.mjs, which run under plain node): node stdlib only, nothing that needs Vite.
 */

// A node id: lowercase letters, digits, ".", "_", "-", 1 to 63 characters.
export const NODE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

export function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h) || h.endsWith('.localhost');
}

// A Kubernetes Service name inside the cluster (<svc>.<ns>.svc[.cluster.local]): traffic that never
// leaves the cluster network. Che workspaces (the hub extension, Che) reach their hub this way.
export function isClusterServiceHost(host) {
  const h = String(host || '').toLowerCase();
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?\.[a-z0-9]([a-z0-9-]*[a-z0-9])?\.svc(\.cluster\.local)?$/.test(h);
}

// Why this hub URL is refused, or null: https only, or plain http on a loopback host (the node
// token and everything the hub asks for travel over it). With `cluster` (HOOKED_HUB_CLUSTER_HTTP=1,
// set by the Che controller), plain http to a cluster Service name is accepted too.
export function hubUrlProblem(raw, { cluster = false } = {}) {
  let u;
  try { u = new URL(String(raw)); } catch (_) { return `hub URL "${raw}" is not a URL`; }
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && isLoopbackHost(u.hostname)) return null;
  if (u.protocol === 'http:' && cluster && isClusterServiceHost(u.hostname)) return null;
  if (u.protocol === 'http:') return `hub URL ${u.origin} is plain http: the node token would travel in clear (use https, or a loopback host)`;
  return `hub URL ${u.origin}: only https (or http on loopback) is supported`;
}

// A hub URL without its trailing slashes, so two spellings of the same hub compare equal.
export const normalizeHubUrl = (raw) => String(raw || '').trim().replace(/\/+$/, '');
