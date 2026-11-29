/*
 * The hub module's lifecycle (cf. server/modules.js). The core only starts it while the module is on
 * AND the multiMachine feature flag is on (manifest `flag`), and stops it when either goes off, so
 * nothing here runs on a hooked that does not use the feature.
 *
 * start: the node registry and its transports (nodes.js: startNodes), then the aggregation
 * (aggregate.js: one session source per node). stop: the reverse, every source unregistered.
 *
 * nodes.js is looked up through import.meta.glob rather than imported: a checkout without it (or
 * a broken one) still boots, with the hub running and no machine, and says so once in the log.
 */
import { startHub, stopHub, applyHubSettings } from './hub.js';
import { createAggregator } from './aggregate.js';

const NODES = import.meta.glob('./nodes.js');

// Pinned on globalThis like the hub's state: a Vite re-execution must not orphan a running
// aggregator. `gen` invalidates a start whose async load lands after a stop.
const LIFE = (globalThis[Symbol.for('hooked.hub.lifecycle')] ??= { gen: 0, nodes: null, aggregator: null, ready: null });

async function loadNodes() {
  const load = NODES['./nodes.js'];
  if (!load) {
    console.warn('[hooked] hub: no node registry (modules/hub/server/nodes.js is missing): the hub lists no machine');
    return null;
  }
  try {
    return await load();
  } catch (e) {
    console.warn(`[hooked] hub: the node registry failed to load: ${e?.message || e}`);
    return null;
  }
}

// `nodesApi` lets the tests hand in a fake registry instead of nodes.js.
async function startAll({ service, settings, nodesApi } = {}) {
  const gen = ++LIFE.gen;
  const api = nodesApi || await loadNodes();
  if (!api || gen !== LIFE.gen) return;
  try {
    await api.startNodes?.({ service, settings });
  } catch (e) {
    console.warn(`[hooked] hub: the node registry did not start: ${e?.message || e}`);
    return;
  }
  if (gen !== LIFE.gen) { try { await api.stopNodes?.(); } catch (_) { /* ignore */ } return; }
  LIFE.nodes = api;
  LIFE.aggregator = createAggregator({ nodes: api });
  LIFE.aggregator.start();
}

function stopAll() {
  LIFE.gen++;
  try { LIFE.aggregator?.stop(); } catch (e) { console.warn(`[hooked] hub: aggregation stop: ${e?.message || e}`); }
  LIFE.aggregator = null;
  const api = LIFE.nodes;
  LIFE.nodes = null;
  try {
    const r = api?.stopNodes?.();
    r?.catch?.(() => {});
  } catch (e) { console.warn(`[hooked] hub: node registry stop: ${e?.message || e}`); }
}

export default {
  start({ service, settings, nodesApi } = {}) {
    startHub({ service, settings });
    LIFE.ready = startAll({ service, settings, nodesApi });
    return LIFE.ready;
  },
  stop() {
    stopAll();
    stopHub();
  },
  applySettings(settings) { applyHubSettings(settings); },
};

// For tests: the start in progress, the running aggregator.
export const hubLifecycleState = () => ({ ready: LIFE.ready, aggregator: LIFE.aggregator, nodes: LIFE.nodes });
