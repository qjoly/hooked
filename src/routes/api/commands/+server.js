import { json } from '@sveltejs/kit';
import { scanAllSessions, matchCommands, agentSupportedCommands, getProvider, getEngine, defaultProviderId } from '#lib/server/core.js';

// « / » auto-completion, per provider (explicit `provider` from the New session screen, or the
// session's when `id` is given): the engine's `slashCommands(provider, cwd, live)`, given what a
// driven session of that provider declared live (Claude: the CLI's supportedCommands, the only
// source for bundled skills; ACP: available_commands_update), else that live list alone.
export async function GET({ url }) {
  const q = url.searchParams;
  const id = q.get('id');
  let cwd = q.get('cwd') || null;
  const sess = id ? scanAllSessions().find((x) => x.id === id) : null;
  if (!cwd) cwd = sess && sess.project;
  const provider = q.get('provider') || (sess && sess.provider) || defaultProviderId();
  const pconf = getProvider(provider);
  const engine = pconf ? getEngine(pconf.engine) : null;
  const live = await agentSupportedCommands(id, provider);
  const list = engine && typeof engine.slashCommands === 'function'
    ? engine.slashCommands(pconf, cwd, live)
    : (live ? live.commands : []);
  return json({ commands: matchCommands(list || [], q.get('q') || '') });
}
