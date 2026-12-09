/*
 * A minimal Kubernetes API client for the Che controller: just what it needs (DevWorkspaces in one
 * namespace), node stdlib only, no client library.
 *
 *   kubeFromEnv(env)  → { url, token(), ca, namespace } | null
 *        In a pod: KUBERNETES_SERVICE_HOST/PORT and the ServiceAccount files under
 *        /var/run/secrets/kubernetes.io/serviceaccount (token re-read on every call: kubelet
 *        rotates it). Outside a cluster (tests, a dev box): HOOKED_CHE_KUBE_URL, with
 *        HOOKED_CHE_KUBE_TOKEN or HOOKED_CHE_KUBE_TOKEN_FILE, HOOKED_CHE_KUBE_CA (a PEM file).
 *   kubeRequest(kube, method, path, body?, { contentType }) → { status, data }
 *
 * The namespace comes from the controller's config (che.json / HOOKED_CHE_NAMESPACE), else the
 * pod's own namespace. The RBAC the chart gives the hub is limited to that namespace.
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';

const SA_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';
const TIMEOUT_MS = 15_000;
const MAX_BODY = 8 * 1024 * 1024;

const readOr = (file, fallback = '', readFile = (p) => fs.readFileSync(p, 'utf8')) => {
  try { return String(readFile(file)).trim(); } catch (_) { return fallback; }
};

function kubeFromEnv(env = process.env, { readFile = (p) => fs.readFileSync(p, 'utf8'), saDir = SA_DIR } = {}) {
  if (env.HOOKED_CHE_KUBE_URL) {
    const url = String(env.HOOKED_CHE_KUBE_URL).replace(/\/+$/, '');
    const tokenFile = env.HOOKED_CHE_KUBE_TOKEN_FILE;
    return {
      url,
      token: () => (tokenFile ? readOr(tokenFile, '', readFile) : String(env.HOOKED_CHE_KUBE_TOKEN || '')),
      ca: env.HOOKED_CHE_KUBE_CA ? readOr(env.HOOKED_CHE_KUBE_CA, '', readFile) || undefined : undefined,
      namespace: readOr(`${saDir}/namespace`, '', readFile),
      inCluster: false,
    };
  }
  const host = env.KUBERNETES_SERVICE_HOST;
  if (!host) return null;
  const token = readOr(`${saDir}/token`, '', readFile);
  if (!token) return null;
  const port = env.KUBERNETES_SERVICE_PORT || '443';
  const h = host.includes(':') ? `[${host}]` : host;
  return {
    url: `https://${h}:${port}`,
    token: () => readOr(`${saDir}/token`, '', readFile),
    ca: readOr(`${saDir}/ca.crt`, '', readFile) || undefined,
    namespace: readOr(`${saDir}/namespace`, '', readFile),
    inCluster: true,
  };
}

/**
 * One API call. Resolves { status, data } (data: parsed JSON, or the raw text), rejects only when
 * the API server cannot be reached.
 */
function kubeRequest(kube, method, path, body, { contentType = 'application/json', timeoutMs = TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(kube.url + path);
    const lib = u.protocol === 'https:' ? https : http;
    const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const headers = { Accept: 'application/json' };
    const tok = kube.token();
    if (tok) headers.Authorization = `Bearer ${tok}`;
    if (payload) { headers['Content-Type'] = contentType; headers['Content-Length'] = String(payload.length); }
    const req = lib.request(u, { method, headers, ca: kube.ca, timeout: timeoutMs }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) { req.destroy(new Error('Kubernetes API answer too large')); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = text;
        try { data = text ? JSON.parse(text) : null; } catch (_) { /* keep the text */ }
        resolve({ status: res.statusCode || 0, data });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`Kubernetes API timed out after ${timeoutMs} ms`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// The message of a Kubernetes Status answer, or a generic one.
const kubeError = (r) => (r && r.data && typeof r.data === 'object' && r.data.message) || `HTTP ${r?.status}`;

export { kubeFromEnv, kubeRequest, kubeError, SA_DIR };
