/*
 * /api/memory: GET → { projects, total, byType }, the memories of every project (server/memory.js).
 */
import { readAllMemories } from './server/memory.js';

export default (ctx) => ({
  '': { GET: () => ctx.json(readAllMemories(ctx.projectsDir)) },
});
