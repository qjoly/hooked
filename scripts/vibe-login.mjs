#!/usr/bin/env node
// Signs Mistral Vibe in without a local browser: prints the sign-in URL, then waits for it.
// Usage: kubectl exec -it <pod> -- node /app/scripts/vibe-login.mjs
import { spawn } from 'node:child_process';

const agent = spawn(process.env.VIBE_ACP_BIN || 'vibe-acp', [], { stdio: ['pipe', 'pipe', 'inherit'] });
const waits = new Map();
let buf = '';
let next = 0;

agent.stdout.on('data', (chunk) => {
  buf += chunk;
  for (let i; (i = buf.indexOf('\n')) >= 0;) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    waits.get(msg.id)?.(msg);
  }
});
agent.on('exit', (code) => { if (waits.size) fail(`vibe-acp exited (${code})`); });

function call(method, params) {
  return new Promise((resolve) => {
    const id = ++next;
    waits.set(id, (msg) => { waits.delete(id); resolve(msg); });
    agent.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

function fail(message) {
  console.error(`vibe-login: ${message}`);
  agent.kill();
  process.exit(1);
}

const auth = async (action, extra = {}) => {
  const res = await call('authenticate', { methodId: 'browser-auth-delegated', _meta: { action, ...extra } });
  if (res.error) return { error: res.error.message || JSON.stringify(res.error) };
  return res.result?._meta?.['browser-auth-delegated'] || {};
};

await call('initialize', { protocolVersion: 1, clientCapabilities: { _meta: { 'browser-auth-delegated': true } } });
const { attemptId, signInUrl, expiresAt, error } = await auth('start');
if (!signInUrl) fail(error || 'no sign-in URL returned');
console.log(`Open this URL and sign in with your Mistral account (expires ${expiresAt}):\n\n${signInUrl}\n`);
// Mistral answers 429 after ~40 s of Vibe's 3 s polling and Vibe gives up; the attempt stays valid, so back off and retry.
let done;
while (!(done = await auth('complete', { attemptId })).status) {
  if (!/could not be retrieved/.test(done.error) || Date.now() > Date.parse(expiresAt)) fail(done.error);
  await new Promise((r) => setTimeout(r, 20_000));
}
console.log(`Signed in (${done.persistResult || done.status}).`);
agent.kill();
