/*
 * The Che module's lifecycle (cf. server/modules.js). Started while the module is on AND the
 * cheWorkspaces feature flag is on (manifest `flag`). It needs the hub: the workspaces join this
 * hooked as machines (modules/hub), so with the hub module off the controller stays idle.
 *
 * start: the controller loop (workspaces.js) over the hub's node registry and enrolment codes,
 * the Kubernetes API (kube.js) and che.json (config.js). stop: the loop stops; workspaces keep
 * running and the next start picks them up (their records are on disk).
 */
import path from 'node:path';
import { HOOKED_DIR } from '#server/config.js';
import { readSettings } from '#server/settings.js';
import { moduleActive } from '#modules/index.js';
import { listNodes, revokeNode, transportFor, onNodesChange } from '#modules/hub/server/nodes.js';
import { createCode, cancelCode } from '#modules/hub/server/enroll.js';
import { kubeFromEnv, kubeRequest } from './kube.js';
import { loadConfig, configProblem } from './config.js';
import { createController } from './workspaces.js';

const RECORDS_FILE = path.join(HOOKED_DIR, 'che-workspaces.json');

// Pinned on globalThis: a Vite re-execution must not start a second loop.
const CHE = (globalThis[Symbol.for('hooked.che')] ??= { controller: null, running: false });

const kube = () => kubeFromEnv();
const hubOn = () => moduleActive(readSettings(), 'hub');

// The effective config, with `problem` set when workspaces cannot be created (no cluster, no hub).
function effectiveConfig() {
  const k = kube();
  const cfg = loadConfig({ podNamespace: k?.namespace || '' });
  let problem = null;
  if (!k) problem = 'no Kubernetes API: run the hub in a pod with the chart\'s che RBAC, or set HOOKED_CHE_KUBE_URL';
  else if (!hubOn()) problem = 'the Machines module (hub) is off: workspaces join this hooked as machines';
  else problem = configProblem(cfg);
  return { ...cfg, problem, inCluster: !!k?.inCluster };
}

function controller() {
  CHE.controller ??= createController({
    file: RECORDS_FILE,
    config: effectiveConfig,
    kube: (method, p, body, opts) => {
      const k = kube();
      if (!k) return Promise.reject(new Error('no Kubernetes API'));
      return kubeRequest(k, method, p, body, opts);
    },
    nodes: { listNodes, revokeNode, transportFor, onNodesChange },
    codes: { createCode, cancelCode },
  });
  return CHE.controller;
}

export default {
  start() {
    if (CHE.running) return;
    CHE.running = true;
    controller().start();
  },
  stop() {
    CHE.running = false;
    CHE.controller?.stop();
  },
  // Listed in the Modules card only where a Kubernetes API can be reached.
  available() { return !!kube(); },
};

export { controller, effectiveConfig };
