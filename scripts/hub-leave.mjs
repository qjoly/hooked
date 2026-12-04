#!/usr/bin/env node
// Leave the hub this machine is enrolled with (`mise run hub-leave`). Logic: extensions/node/lib/enroll.js.
import { runLeave } from '../extensions/node/lib/enroll.js';

process.exitCode = await runLeave(process.argv.slice(2));
