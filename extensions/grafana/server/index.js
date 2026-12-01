/*
 * The Grafana views extension's lifecycle: nothing runs in the background; the gateway client
 * needs to know where hooked keeps its tokens.
 */
import { useGatewayDir } from './gateway.js';
import { useQueryContext } from './queryResult.js';

export default {
  start(ctx) {
    useGatewayDir(ctx.hookedDir);
    useQueryContext(ctx);
  },
};
