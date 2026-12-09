// Fictional sessions for one simulated machine (scripts/sim/fleet.mjs): a few Claude transcripts in
// git repos of their own, so each machine's list, badges and Review have something to show. Ids
// are random, so two machines never share a session id (the hub routes requests by id).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const MIN = 60e3;
const H = 60 * MIN;

const writeJsonl = (fp, rows) => { fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, rows.map((r) => JSON.stringify(r)).join('\n') + '\n'); };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 'sim', GIT_AUTHOR_EMAIL: 'sim@example.com', GIT_COMMITTER_NAME: 'sim', GIT_COMMITTER_EMAIL: 'sim@example.com' } });

// What each machine works on: [project, branch, title, prompt, reply, ago].
const PLANS = {
  hub: [
    ['ops-runbooks', 'main', 'Write the on-call runbook for the hub', 'Draft a runbook for when a machine stays offline.', 'Here is a first draft: check the tunnel with `mise run hub-status`, then the reverse proxy buffering…', 20 * MIN],
  ],
  laptop: [
    ['acme-api', 'feat/rate-limit', 'Add a rate limiter to the login route', 'Add a per-IP rate limiter on POST /login, 10 attempts per 15 minutes.', 'Done: a sliding window keyed by IP, with a Retry-After header. Tests added in test/login.test.js.', 8 * MIN],
    ['storefront', 'main', 'Fix the cart total rounding', 'The cart total is off by one cent on some baskets. Find out why.', 'Prices are summed as floats. I switched to integer cents; the failing basket now totals 19.99.', 2 * H],
  ],
  server: [
    ['infra-k8s', 'main', 'Right-size the api chart', 'The api pods get OOMKilled at peak. Propose new requests and limits.', 'Peak usage is 410Mi. I suggest requests 256Mi / limits 512Mi, and an HPA on memory.', 35 * MIN],
    ['batch-jobs', 'main', 'Nightly export takes 3 hours', 'Profile the nightly export and tell me where the time goes.', 'Most of it is N+1 queries in exportOrders. Batching them by 500 should bring it under 20 minutes.', 5 * H],
  ],
};

/**
 * Writes the machine's repos under `codeDir` and its transcripts under `projectsDir` (Claude's
 * ~/.claude/projects layout). → [{ id, cwd, title }]
 */
export function writeMachineData(machine, { codeDir, projectsDir }) {
  const out = [];
  const now = Date.now();
  for (const [project, branch, title, prompt, reply, ago] of PLANS[machine] || []) {
    const cwd = path.join(codeDir, project);
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(cwd, 'README.md'), `# ${project}\n\nA fictional project of the simulated machine "${machine}".\n`);
    git(cwd, 'init', '-q', '-b', 'main');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-q', '-m', 'init');
    if (branch !== 'main') git(cwd, 'checkout', '-q', '-b', branch);
    const id = randomUUID();
    const t0 = now - ago;
    const iso = (ms) => new Date(ms).toISOString();
    const rows = [
      { type: 'user', isSidechain: false, sessionId: id, cwd, gitBranch: branch, timestamp: iso(t0 - 2 * MIN), message: { role: 'user', content: prompt } },
      { type: 'assistant', sessionId: id, cwd, timestamp: iso(t0), message: { id: `m-${id.slice(0, 8)}`, model: 'claude-sonnet-4-6', usage: { input_tokens: 900, output_tokens: 420, cache_read_input_tokens: 12000, cache_creation_input_tokens: 1800 }, content: [{ type: 'text', text: reply }] } },
      { type: 'ai-title', aiTitle: `${title}`, sessionId: id },
    ];
    writeJsonl(path.join(projectsDir, cwd.replace(/[/.]/g, '-'), `${id}.jsonl`), rows);
    out.push({ id, cwd, title });
  }
  return out;
}
