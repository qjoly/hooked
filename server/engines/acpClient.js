// Minimal Agent Client Protocol client (stdio, newline-delimited JSON-RPC 2.0), shared by the acp
// engine (server/engines/acp.js) and provider sign-in (server/acpAccounts.js).
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

export const ACP_DEFER = Symbol('acp-defer');
export const RPC_TIMEOUT = 120_000;

export const expandHome = (p) => (typeof p === 'string' && (p === '~' || p.startsWith('~/')) ? path.join(os.homedir(), p.slice(1)) : p);

export function commandOf(provider) {
  return provider && provider.command ? expandHome(provider.command) : null;
}

export class AcpClient {
  constructor(cmd, args, { cwd, env }) {
    this.nextId = 1;
    this.pending = new Map();
    this.onNotification = null; // (method, params)
    this.onRequest = null;      // (id, method, params) -> result | { __error } | ACP_DEFER
    this.onExit = null;
    this.stderr = '';
    this.proc = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.exited = new Promise((resolve) => { this.proc.once('exit', resolve); this.proc.once('error', resolve); });
    let buf = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (line.trim()) this._handleLine(line);
      }
    });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-4096); });
    this.proc.stdin.on('error', () => {}); // EPIPE after the agent died: reported through 'exit'
    const fail = (why) => {
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error(why)); }
      this.pending.clear();
      if (this.onExit) { const f = this.onExit; this.onExit = null; f(why); }
    };
    this.proc.on('error', (e) => fail(`agent failed to start: ${(e && e.message) || e}`));
    this.proc.on('exit', (code, signal) => fail(`agent exited (${code ?? signal})`));
  }

  _handleLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch (_) { return; }
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(Object.assign(new Error(msg.error.message || 'ACP error'), { acpCode: msg.error.code, data: msg.error.data }));
        else p.resolve(msg.result);
      }
      return;
    }
    if (msg.id !== undefined && msg.method) {
      let result;
      try { result = this.onRequest ? this.onRequest(msg.id, msg.method, msg.params || {}) : { __error: { code: -32601, message: 'method not found' } }; }
      catch (e) { result = { __error: { code: -32603, message: String((e && e.message) || e) } }; }
      if (result === ACP_DEFER) return;
      if (result && result.__error) this.send({ jsonrpc: '2.0', id: msg.id, error: result.__error });
      else this.send({ jsonrpc: '2.0', id: msg.id, result: result === undefined ? null : result });
      return;
    }
    if (msg.method && this.onNotification) {
      try { this.onNotification(msg.method, msg.params || {}); } catch (_) { /* a bad update must not kill the session */ }
    }
  }

  send(obj) {
    try { this.proc.stdin.write(JSON.stringify(obj) + '\n'); } catch (_) { /* agent gone */ }
  }

  notify(method, params) { this.send({ jsonrpc: '2.0', method, params }); }

  call(method, params, timeoutMs = RPC_TIMEOUT) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP ${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs) : null;
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  // Resolves once the process is gone.
  close() {
    try { this.proc.stdin.end(); } catch (_) {}
    if (this.proc.exitCode == null && this.proc.signalCode == null) {
      const t = setTimeout(() => { try { this.proc.kill('SIGTERM'); } catch (_) {} }, 2000);
      t.unref?.();
      this.exited.then(() => clearTimeout(t));
    }
    return this.exited;
  }
}

