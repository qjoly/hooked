#!/usr/bin/env node
// This machine's hub enrollment and tunnel state (`mise run hub-status`). Logic: extensions/node/lib/enroll.js.
import { runStatus } from '../extensions/node/lib/enroll.js';

process.exitCode = await runStatus(process.argv.slice(2));
