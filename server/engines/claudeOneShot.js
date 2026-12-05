/*
 * The Claude engine's `oneShot` hook (server/oneShot.js): one headless `claude -p` that leaves no
 * trace. No transcript (it would show up as a session), no hooks (events.jsonl), no tools, no MCP,
 * a neutral cwd so no project CLAUDE.md loads. The prompt goes on stdin: a digest outgrows argv.
 */
import { spawn } from 'node:child_process';
import os from 'node:os';
import { resolveClaudeBin } from '../commands.js';
import { isValidModelArg } from '../config.js';
import { resultEnvelope } from '../claudeJson.js';
import { loginEnv } from '../agent.js';

const SMALL_MODEL = 'haiku';
const TRACELESS = [
  '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--disable-slash-commands',
  '--settings', JSON.stringify({ disableAllHooks: true }),
];

// `model`: 'small', a model the CLI takes (else its default), or nothing.
export function claudeOneShotArgs(model) {
  const m = model === 'small' ? SMALL_MODEL : model;
  return ['-p', '--output-format', 'json', ...(m && isValidModelArg(m) ? ['--model', m] : []), ...TRACELESS];
}

// A signed-out CLI ran no model, so the next provider may take the call.
const SIGNED_OUT = /not logged in|please run \/login|invalid api key/i;

export function claudeOneShotResult(code, out, err) {
  const envl = resultEnvelope(out);
  if (envl && !envl.is_error && typeof envl.result === 'string') return { ok: true, text: envl.result, error: '' };
  const why = envl && envl.is_error ? String(envl.result || 'error') : (err || out).trim().slice(0, 300);
  if (SIGNED_OUT.test(why)) return { unavailable: 'claude is not signed in' };
  return { ok: false, text: '', error: `claude -p failed (exit ${code})${why ? ': ' + why : ''}` };
}

export async function claudeOneShot(provider, prompt, { model = null, timeout = 120_000 } = {}) {
  const bin = resolveClaudeBin();
  if (!bin) return { unavailable: 'claude binary not found' };
  const env = { ...process.env, ...(await loginEnv()) };
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let child;
    try {
      child = spawn(bin, claudeOneShotArgs(model), { cwd: os.tmpdir(), env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { return finish({ ok: false, text: '', error: 'claude -p failed to start: ' + ((e && e.message) || e) }); }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} finish({ ok: false, text: '', error: 'claude -p timed out' }); }, timeout);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { if (err.length < 4000) err += d; });
    child.on('error', (e) => { clearTimeout(timer); finish({ ok: false, text: '', error: 'claude -p failed to start: ' + ((e && e.message) || e) }); });
    child.on('close', (code) => { clearTimeout(timer); finish(claudeOneShotResult(code, out, err)); });
    child.stdin.on('error', () => {});
    try { child.stdin.write(String(prompt || '')); child.stdin.end(); } catch (_) {}
  });
}
