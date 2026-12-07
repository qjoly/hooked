#!/usr/bin/env node
// Signs a provider in through the running hooked (Accounts without the dashboard), e.g. in a pod:
//   kubectl exec -it deploy/hooked -- node /app/scripts/provider-login.mjs vibe
// Usage: provider-login.mjs <provider> [account] [--api-key]. HOOKED_URL or HOOKED_PORT find hooked.
import readline from 'node:readline/promises';

const argv = process.argv.slice(2);
const [provider, wanted] = argv.filter((a) => !a.startsWith('--'));
const apiKey = argv.includes('--api-key');
const base = process.env.HOOKED_URL || `http://localhost:${process.env.HOOKED_PORT || 4123}`;
if (!provider) { console.error('usage: provider-login.mjs <provider> [account] [--api-key]'); process.exit(2); }

const fail = (msg) => { console.error(`provider-login: ${msg}`); process.exit(1); };
async function api(body) {
  const r = await fetch(base + '/api/provider-accounts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider, ...body }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.ok === false) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}

let account = wanted;
if (!account) {
  const r = await fetch(`${base}/api/provider-accounts?provider=${encodeURIComponent(provider)}&fresh=1`).catch((e) => fail(`${base}: ${e.message}`));
  const d = await r.json().catch(() => ({}));
  if (!r.ok) fail(d.error || `HTTP ${r.status}`);
  if (!d.available) fail(d.note || `${provider} is not available`);
  const ids = [...(d.accounts || []).map((a) => `${a.id} (${a.status})`), ...(d.addable || [])];
  if ((d.accounts || []).length !== 1) fail(`name the account to sign in: ${ids.join(', ') || 'none listed'}`);
  account = d.accounts[0].id;
}

let { login } = await api({ action: 'login', account, apiKey }).catch((e) => fail(e.message));
process.on('SIGINT', () => api({ action: 'login-cancel', id: login.id }).catch(() => {}).finally(() => process.exit(130)));
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
let shown = false;
while (!login.done) {
  if (login.url && !shown) {
    shown = true;
    const until = login.expiresAt ? ` (expires ${new Date(login.expiresAt).toLocaleTimeString()})` : '';
    console.log(`Open this URL and sign in${until}:\n\n${login.url}\n`);
  }
  if (login.needsKey || login.needsPaste) {
    await api({ action: 'login-input', id: login.id, text: await rl.question(login.needsKey ? 'API key: ' : 'Code: ') });
  }
  await new Promise((r) => setTimeout(r, 1500));
  login = (await api({ action: 'login-status', id: login.id })).login;
}
rl.close();
if (!login.ok) fail(login.output || 'the sign-in ended before completing');
console.log('Signed in.');
