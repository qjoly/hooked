#!/usr/bin/env node
// This machine's hub enrollment and tunnel state (`mise run hub-status`). Logic: modules/node/lib/enroll.js.
import { runStatus } from '../modules/node/lib/enroll.js';

process.exitCode = await runStatus(process.argv.slice(2));
