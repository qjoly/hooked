#!/usr/bin/env node
// Enroll this machine with a hooked hub (`mise run hub-join`). Logic: extensions/node/lib/enroll.js.
import { runJoin } from '../extensions/node/lib/enroll.js';

process.exitCode = await runJoin(process.argv.slice(2));
