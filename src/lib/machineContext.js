// The machine whose session a component renders (multi-machine hub), for the calls inside it that
// name no session (a terminal id, an image path): SessionDetail sets it, Terminal / PtyBlock /
// MessageImages read it. Null (or no provider) means this machine. Only set while the session can
// be driven (multiMachineDrive), so with the flag off everything stays local as in V1.
import { getContext, setContext } from 'svelte';

const KEY = 'hooked.machine';

// `get`: () => node id | null (a getter, so the value stays reactive).
export const provideMachine = (get) => setContext(KEY, get);
export function useMachine() {
  const get = getContext(KEY);
  return () => (typeof get === 'function' ? get() || null : null);
}
