/*
 * The Che controller's lifecycle, inside the hub extension: started while the hub runs AND the
 * `featureFlags.cheWorkspaces` setting is on (server/index.js). The workspaces join this hooked as
 * machines, so the controller works over the hub's own node registry and enrolment codes.
 *
 * start: the controller loop (workspaces.js) over the Kubernetes API (kube.js) and che.json
 * (config.js). stop: the loop stops; workspaces keep running and the next start picks them up
 * (their records are on disk).
 */
import path from 'node:path';
import { core, flag } from '../core.js';
import { listNodes, revokeNode, transportFor, onNodesChange } from '../nodes.js';
import { createCode, cancelCode } from '../enroll.js';
import { kubeFromEnv, kubeRequest } from './kube.js';
import { loadConfig, configProblem } from './config.js';
import { createController } from './workspaces.js';

// Module state, not pinned: a hot update stops this copy's loop before the next copy starts its own.
let controllerInstance = null;
let running = false;

const kube = () => kubeFromEnv();

// The effective config, with `problem` set when workspaces cannot be created.
function effectiveConfig() {
  const k = kube();
  const cfg = loadConfig({ podNamespace: k?.namespace || '' });
  let problem = null;
  if (!flag('cheWorkspaces')) problem = 'Che workspaces are off (Settings → Extensions → Machines)';
  else if (!k) problem = 'no Kubernetes API: run the hub in a pod with the chart\'s che RBAC, or set HOOKED_CHE_KUBE_URL';
  else problem = configProblem(cfg, { authMode: core().authMode() });
  return { ...cfg, problem, inCluster: !!k?.inCluster };
}

function controller() {
  controllerInstance ??= createController({
    file: path.join(core().hookedDir, 'che-workspaces.json'),
    config: effectiveConfig,
    kube: (method, p, body, opts) => {
      const k = kube();
      if (!k) return Promise.reject(new Error('no Kubernetes API'));
      return kubeRequest(k, method, p, body, opts);
    },
    nodes: { listNodes, revokeNode, transportFor, onNodesChange },
    codes: { createCode, cancelCode },
    log: (m) => core().log(`che: ${m}`),
  });
  return controllerInstance;
}

function cheStart() {
  if (running) return;
  running = true;
  controller().start();
}

function cheStop() {
  running = false;
  controllerInstance?.stop();
}

export { cheStart, cheStop, controller, effectiveConfig };
