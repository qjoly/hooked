// Sessions of another machine (multi-machine hub): GET /api/sessions stamps them with `node` (the
// machine's id) and `nodeLabel` (server/sessionSources.js). A session without `node` is local and
// every helper here leaves it alone. Pure, shared by the components.
import { flagOn } from './featureFlags.js';

export const isRemote = (s) => !!s?.node;
export const machineLabel = (s) => (s?.node ? s.nodeLabel || s.node : '');

// May this page drive the session (reply, approve, switch mode or model…)? A local session always;
// a remote one only with multiMachineDrive (V1 is read-only, the hub refuses the writes anyway).
export const canDrive = (s, settings) => !isRemote(s) || flagOn(settings, 'multiMachineDrive');

export const READ_ONLY_HINT = 'Read-only (V1): this session runs on another machine. Driving it from the hub needs the multiMachineDrive feature flag.';
