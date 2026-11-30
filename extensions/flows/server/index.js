/*
 * The Flows extension's lifecycle. The service adopts every running run once the driven sessions are
 * back (`afterResume`: after the boot's resume, or at once when the extension starts later); a bare
 * `npm run live` starts the engine lazily, for the runs it starts itself.
 */
import { useFlowsContext, startFlowEngine, stopFlowEngine } from './flows.js';

export default {
  start(ctx) { useFlowsContext(ctx); },
  afterResume(ctx) { if (ctx.service) startFlowEngine({ adopt: true }); },
  stop() { stopFlowEngine(); },
};
