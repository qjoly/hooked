#!/usr/bin/env node
// Enroll this machine with a hooked hub (`mise run hub-join`). Logic: modules/node/lib/enroll.js.
import { runJoin } from '../modules/node/lib/enroll.js';

process.exitCode = await runJoin(process.argv.slice(2));
