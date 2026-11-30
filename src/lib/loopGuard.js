// A session stuck repeating the same failing tool call (a weak model resending one broken script
// forever): after LOOP_LIMIT identical failures in a row, hooked interrupts the turn. After the
// tool loop guardrails of Hermes Agent. Pure, shared by the Claude and pi drivers.

export const LOOP_LIMIT = 4;

function stable(v) {
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
  return JSON.stringify(v ?? null);
}

/** Same tool with the same input, whatever the key order. */
export function toolSignature(name, input) {
  return `${name || '?'} ${stable(input)}`;
}

/**
 * One finished tool call. → the guard's next state, and `stuck` once LOOP_LIMIT identical calls
 * failed in a row. A success or another call starts over.
 */
export function trackToolResult(guard, { name, sig, isError }) {
  if (!isError || !sig) return { guard: { sig: null, name: null, count: 0 }, stuck: false };
  const count = guard && guard.sig === sig ? guard.count + 1 : 1;
  return { guard: { sig, name, count }, stuck: count >= LOOP_LIMIT };
}
