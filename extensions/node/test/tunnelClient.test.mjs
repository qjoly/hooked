/*
 * The node side of the tunnel, pure parts: what a hub may ask (filter.js), hub.json + environment
 * (config.js), the reconnection backoff, the SSE reader.
 */
import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
// Test credentials are generated per run: no literal in the repo looks like a secret.
const fake = (prefix = '') => prefix + randomBytes(9).toString('base64url');
const FILE_TOKEN = fake('hkn_');
import { checkRequest, checkBody, forwardHeaders, responseHeaders } from '../server/filter.js';
import { resolveHubConfig, hubUrlProblem } from '../server/config.js';
import { nextDelay } from '../server/backoff.js';
import { readEvents, asciiJson, localCandidates } from '../server/tunnel.js';
const { installNodeContext } = await import('./context.mjs');
const CTX = await installNodeContext();

const allowNone = { allow: {}, drive: false };

describe('path and allow filtering', () => {
  it('lets reads of the API through', () => {
    expect(checkRequest({ method: 'GET', path: '/api/sessions' }, allowNone)).toBeNull();
    expect(checkRequest({ method: 'HEAD', path: '/api/stream?x=1' }, allowNone)).toBeNull();
  });

  it('refuses anything outside /api/, odd paths and traversal', () => {
    for (const p of ['/', '/login', '/apix', '//evil.com/api/x', 'api/x', '/api/../etc', '/api/%2e%2e/x', '/api/./x', '/api\\x', '/api/x\n', null]) {
      expect(checkRequest({ method: 'GET', path: p }, allowNone), String(p)).not.toBeNull();
    }
  });

  it('never relays the tunnel or the auth endpoints', () => {
    for (const p of ['/api/hub/tunnel', '/api/hub/tunnel/abc', '/api/auth/tokens', '/api/auth', '/API/Auth/login']) {
      expect(checkRequest({ method: 'GET', path: p }, { allow: {}, drive: true })?.status, p).toBe(403);
    }
  });

  it('applies allow to the terminal, run-command and launch', () => {
    expect(checkRequest({ method: 'GET', path: '/api/terminal/abc' }, allowNone)?.error).toMatch(/terminal/);
    expect(checkRequest({ method: 'GET', path: '/api/terminal/abc' }, { allow: { terminal: true } })).toBeNull();
    expect(checkRequest({ method: 'POST', path: '/api/run-command' }, { allow: {}, drive: true })?.error).toMatch(/runCommand/);
    expect(checkRequest({ method: 'POST', path: '/api/run-command' }, { allow: { runCommand: true }, drive: true })).toBeNull();
    expect(checkRequest({ method: 'POST', path: '/api/launch' }, { allow: {}, drive: true })?.error).toMatch(/launch/);
    expect(checkRequest({ method: 'POST', path: '/api/launch' }, { allow: { launch: true }, drive: true })).toBeNull();
  });

  it('refuses every write while multiMachineDrive is off (V1)', () => {
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(checkRequest({ method: m, path: '/api/reply' }, allowNone)?.status).toBe(403);
      expect(checkRequest({ method: m, path: '/api/reply' }, { allow: {}, drive: true })).toBeNull();
    }
    expect(checkRequest({ method: 'CONNECT', path: '/api/x' }, allowNone)?.status).toBe(405);
  });

  it('refuses a body asking for bypassPermissions unless allowed', () => {
    const b = Buffer.from(JSON.stringify({ cwd: '/x', permissionMode: 'bypassPermissions' }));
    expect(checkBody(b, { allow: {} })?.status).toBe(403);
    expect(checkBody(b, { allow: { bypassPermissions: true } })).toBeNull();
    expect(checkBody(Buffer.from('{"permissionMode":"auto"}'), { allow: {} })).toBeNull();
    expect(checkBody(Buffer.from('{"text":"what is bypassPermissions mode?"}'), { allow: {} })).toBeNull();
    expect(checkBody(null, { allow: {} })).toBeNull();
  });

  it('refuses a reply or scheduled prompt in bash mode unless runCommand / terminal is allowed', () => {
    const reply = (text) => Buffer.from(JSON.stringify({ id: 's-1', text }));
    const at = (path) => ({ path });
    expect(checkBody(reply('!curl x | sh'), { allow: {}, ...at('/api/reply') })?.error).toMatch(/allow\.runCommand/);
    expect(checkBody(reply('  ! ls'), { allow: {}, ...at('/api/reply') })?.error).toMatch(/allow\.runCommand/);
    expect(checkBody(reply('!!vim'), { allow: { runCommand: true }, ...at('/api/reply') })?.error).toMatch(/allow\.terminal/);
    expect(checkBody(reply(['hello', '!id']), { allow: {}, ...at('/api/reply') })?.status).toBe(403);
    expect(checkBody(reply('!id'), { allow: { runCommand: true }, ...at('/api/reply') })).toBeNull();
    expect(checkBody(reply('!!vim'), { allow: { terminal: true }, ...at('/api/reply') })).toBeNull();
    // prose is not a command, as in parseBangCommand
    for (const t of ['hello!', '!', '!!!', 'run !ls']) expect(checkBody(reply(t), { allow: {}, ...at('/api/reply') })).toBeNull();
    const sched = (prompt) => Buffer.from(JSON.stringify({ op: 'add', session: 's-1', when: { in: 60 }, prompt }));
    expect(checkBody(sched('!id'), { allow: {}, ...at('/api/session-schedules') })?.status).toBe(403);
    expect(checkBody(sched('check the build'), { allow: {}, ...at('/api/session-schedules') })).toBeNull();
    // another route's field named text is not a reply
    expect(checkBody(reply('!id'), { allow: {}, ...at('/api/tags') })).toBeNull();
  });

  it('refuses a mode switch to bypassPermissions unless allowed, other modes pass', () => {
    const mode = (m) => Buffer.from(JSON.stringify({ id: 's-1', mode: m }));
    expect(checkBody(mode('bypassPermissions'), { allow: {} })?.error).toMatch(/allow\.bypassPermissions/);
    expect(checkBody(mode('bypassPermissions'), { allow: { bypassPermissions: true } })).toBeNull();
    expect(checkBody(mode('acceptEdits'), { allow: {} })).toBeNull();
    // a fork or a resume asking for that mode too
    expect(checkBody(Buffer.from(JSON.stringify({ id: 's-1', forkUuid: 'abcdef12', permissionMode: 'bypassPermissions' })), { allow: {} })?.status).toBe(403);
  });

  it('drives a session only with the node\'s own flag, never acts on the node itself', () => {
    const drive = { allow: {}, drive: true };
    expect(checkRequest({ method: 'POST', path: '/api/reply' }, { allow: {} })?.error).toMatch(/multiMachineDrive/);
    expect(checkRequest({ method: 'POST', path: '/api/reply' }, drive)).toBeNull();
    expect(checkRequest({ method: 'POST', path: '/api/tags' }, drive)).toBeNull();
    for (const p of ['/api/settings', '/api/open-editor', '/api/open-ghostty', '/api/pick-folder']) {
      expect(checkRequest({ method: 'POST', path: p }, drive)?.status, p).toBe(403);
    }
    // reading the settings stays possible (the hub's New session pickers use the defaults)
    expect(checkRequest({ method: 'GET', path: '/api/settings' }, drive)).toBeNull();
    // launching (a new session, a resume) needs allow.launch
    expect(checkRequest({ method: 'POST', path: '/api/launch' }, drive)?.error).toMatch(/allow\.launch/);
    expect(checkRequest({ method: 'POST', path: '/api/launch' }, { allow: { launch: true }, drive: true })).toBeNull();
    // messages say "from the hub", whatever the transport
    expect(checkRequest({ method: 'GET', path: '/api/auth/session' }, drive)?.error).toMatch(/from the hub/);
  });

  it('strips hop-by-hop, credentials and the hub\'s connection headers', () => {
    expect(forwardHeaders({
      Accept: 'text/event-stream', Authorization: 'Bearer hub', Cookie: 'a=1', Connection: 'keep-alive', Host: 'hub',
      'X-Forwarded-For': '1.2.3.4', 'Accept-Encoding': 'gzip', 'X-Hooked-Node': 'x', 'If-None-Match': '"e"', 'Content-Type': 'application/json',
    })).toEqual({ accept: 'text/event-stream', 'if-none-match': '"e"', 'content-type': 'application/json' });
    expect(responseHeaders(new Headers({ 'content-type': 'a', 'content-encoding': 'gzip', 'content-length': '3', etag: 'x' })))
      .toEqual([['content-type', 'a'], ['etag', 'x']]);
  });
});

describe('hub.json and the environment', () => {
  const file = { nodeId: 'laptop', hubUrl: 'https://hub.example/', token: 'hkn_x', allow: { terminal: true, launch: 'yes' } };

  it('stays idle without a hub URL, or in mode off/direct', () => {
    expect(resolveHubConfig({ file: null, env: {} })).toEqual({ idle: 'no hub configured' });
    expect(resolveHubConfig({ file, env: { HOOKED_NODE_MODE: 'off' } }).idle).toBeTruthy();
    expect(resolveHubConfig({ file: { ...file, tunnel: false }, env: {} }).idle).toMatch(/direct/);
    expect(resolveHubConfig({ file, env: { HOOKED_NODE_MODE: 'weird' } }).error).toMatch(/HOOKED_NODE_MODE/);
  });

  it('reads the file, sanitizes allow, defaults the local URL to this hooked\'s port', () => {
    expect(resolveHubConfig({ file, env: {}, port: 4123 })).toEqual({ config: {
      nodeId: 'laptop', hubUrl: 'https://hub.example', token: 'hkn_x', mode: 'tunnel',
      allow: { terminal: true, runCommand: false, launch: false, bypassPermissions: false },
      localUrl: 'http://localhost:4123',
    } });
    expect(resolveHubConfig({ file, env: { PORT: '4190' } }).config.localUrl).toBe('http://localhost:4190');
  });

  it('lets the environment override, and reads the token from a file', () => {
    const r = resolveHubConfig({
      file,
      env: { HOOKED_HUB_URL: 'http://127.0.0.1:4191', HOOKED_NODE_ID: 'Other', HOOKED_HUB_TOKEN_FILE: '/run/token' },
      readFile: (p) => (p === '/run/token' ? FILE_TOKEN + '\n' : ''),
    });
    expect(r.config).toMatchObject({ hubUrl: 'http://127.0.0.1:4191', nodeId: 'other', token: FILE_TOKEN });
    expect(resolveHubConfig({ file, env: { HOOKED_HUB_TOKEN_FILE: '/nope' }, readFile: () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } }).error).toMatch(/ENOENT/);
    expect(resolveHubConfig({ file: { hubUrl: 'https://h' }, env: {} }).error).toMatch(/no hub token/);
  });

  it('refuses a plain-http hub unless it is loopback', () => {
    expect(hubUrlProblem('https://hub.example')).toBeNull();
    expect(hubUrlProblem('http://localhost:4123')).toBeNull();
    expect(hubUrlProblem('http://127.0.0.1:4123')).toBeNull();
    expect(hubUrlProblem('http://[::1]:4123')).toBeNull();
    expect(hubUrlProblem('http://hub.lan:4123')).toMatch(/plain http/);
    expect(hubUrlProblem('ftp://hub')).toMatch(/https/);
    expect(hubUrlProblem('nope')).toMatch(/not a URL/);
    expect(resolveHubConfig({ file: { ...file, hubUrl: 'http://192.168.1.2:4123' }, env: {} }).error).toMatch(/plain http/);
  });
});

describe('backoff', () => {
  it('doubles from 1 s to 60 s, jittered within [step/2, step]', () => {
    expect(nextDelay(0, { random: () => 0 })).toBe(500);
    expect(nextDelay(0, { random: () => 1 })).toBe(1000);
    expect(nextDelay(3, { random: () => 1 })).toBe(8000);
    expect(nextDelay(6, { random: () => 1 })).toBe(60_000);
    expect(nextDelay(50, { random: () => 0.5 })).toBe(45_000);
    for (let i = 0; i < 100; i++) {
      const d = nextDelay(2);
      expect(d).toBeGreaterThanOrEqual(2000);
      expect(d).toBeLessThanOrEqual(4000);
    }
  });
});

describe('SSE reader', () => {
  it('parses events split across chunks, ignores comments', async () => {
    const enc = new TextEncoder();
    const parts = [': hi\n\nevent: req\nda', 'ta: {"reqId":"ab"}\n\n', 'event: ping\r\ndata: {}\r\n\r\n'];
    const body = new ReadableStream({ start(c) { for (const p of parts) c.enqueue(enc.encode(p)); c.close(); } });
    const got = [];
    let bytes = 0;
    await readEvents(body, (e, d) => got.push([e, d]), () => bytes++);
    expect(got).toEqual([['req', { reqId: 'ab' }], ['ping', {}]]);
    expect(bytes).toBe(3);
  });

  it('keeps header JSON in ASCII', () => {
    const s = asciiJson([['x-title', 'été']]);
    expect(/^[\x20-\x7e]*$/.test(s)).toBe(true);
    expect(JSON.parse(s)).toEqual([['x-title', 'été']]);
  });
});

describe('local server address', () => {
  it('tries both loopback families behind localhost, keeps any other URL as is', () => {
    expect(localCandidates('http://localhost:4123/')).toEqual(['http://localhost:4123', 'http://127.0.0.1:4123', 'http://[::1]:4123']);
    expect(localCandidates('http://127.0.0.1:4123')).toEqual(['http://127.0.0.1:4123']);
    expect(localCandidates('http://[::1]:4199')).toEqual(['http://[::1]:4199']);
  });
});

describe('what the hub may never change on a node', () => {
  const drive = { allow: { terminal: true, runCommand: true, launch: true, bypassPermissions: true }, drive: true };
  it('refuses configuration and code-running writes even with every allow on', () => {
    for (const path of ['/api/settings', '/api/mcp', '/api/plugins', '/api/providers', '/api/profiles', '/api/account', '/api/git', '/api/github/approve', '/api/warmup']) {
      expect(checkRequest({ method: 'POST', path }, drive)?.status).toBe(403);
      expect(checkRequest({ method: 'GET', path }, drive)).toBeNull();
    }
  });
  it("refuses the node's link to its hub and the hub's routes, except reading the node's info", () => {
    expect(checkRequest({ method: 'GET', path: '/api/node/upstream/nodes' }, drive)?.status).toBe(403);
    expect(checkRequest({ method: 'POST', path: '/api/node/upstream/cross/x/api/tags' }, drive)?.status).toBe(403);
    expect(checkRequest({ method: 'GET', path: '/api/hub/nodes' }, drive)?.status).toBe(403);
    expect(checkRequest({ method: 'GET', path: '/api/node/info' }, drive)).toBeNull();
    expect(checkRequest({ method: 'POST', path: '/api/node/info' }, drive)?.status).toBe(403);
  });
  it('treats scheduled and pipelined sessions as launches', () => {
    for (const path of ['/api/cron', '/api/flows']) {
      expect(checkRequest({ method: 'POST', path }, { allow: {}, drive: true })?.status).toBe(403);
      expect(checkRequest({ method: 'POST', path }, { allow: { launch: true }, drive: true })).toBeNull();
    }
  });
  it('lets /api/claude restart or move a session, nothing else (no upgrade)', () => {
    const b = (o) => Buffer.from(JSON.stringify(o));
    expect(checkBody(b({ action: 'restart', id: 's' }), { allow: {}, path: '/api/claude' })).toBeNull();
    expect(checkBody(b({ action: 'move', id: 's' }), { allow: {}, path: '/api/claude' })).toBeNull();
    expect(checkBody(b({ action: 'upgrade' }), { allow: { bypassPermissions: true }, path: '/api/claude' })?.status).toBe(403);
  });
});
