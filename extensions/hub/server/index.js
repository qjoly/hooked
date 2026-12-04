/*
 * The hub extension's lifecycle (docs/extensions.md). Off by default; on, this hooked lists the
 * sessions of the machines it knows and serves their tunnel.
 *
 * start: the node registry and its transports (nodes.js: startNodes), then the aggregation
 * (aggregate.js: one session source per machine), and the Che controller while the
 * `featureFlags.cheWorkspaces` setting is on (che/index.js). stop: the reverse, every source
 * unregistered, every channel closed. applySettings: the Che switch.
 */
import { useHubContext, flag } from './core.js';
import { startHub, stopHub } from './hub.js';
import { createAggregator } from './aggregate.js';
import * as nodes from './nodes.js';
import { cheStart, cheStop } from './che/index.js';

// Pinned on globalThis: a hot update stops this copy and starts the next one on the same state.
const LIFE = (globalThis[Symbol.for('hooked.hub.lifecycle')] ??= { aggregator: null });

const applyChe = () => (flag('cheWorkspaces') ? cheStart() : cheStop());

export default {
  start(ctx) {
    useHubContext(ctx);
    startHub();
    try {
      nodes.startNodes();
    } catch (e) {
      ctx.log(`the node registry did not start: ${e?.message || e}`);
      return;
    }
    LIFE.aggregator = createAggregator({ nodes });
    LIFE.aggregator.start();
    // Whoever reaches this hub drives its machines (within each machine's own rules): say it loudly
    // when nothing asks who they are.
    if (ctx.authMode() === 'off' && nodes.listNodes().length) {
      ctx.log(`WARNING: ${nodes.listNodes().length} machine(s) enrolled and authentication is off: anyone who reaches this hub can read and drive their sessions. Turn it on in Settings → Access.`);
    }
    applyChe();
  },
  stop() {
    cheStop();
    try { LIFE.aggregator?.stop(); } catch (_) { /* already stopped */ }
    LIFE.aggregator = null;
    try { nodes.stopNodes()?.catch?.(() => {}); } catch (_) { /* already stopped */ }
    stopHub();
  },
  applySettings() { applyChe(); },
};
