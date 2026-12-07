<script>
  // Accounts modal: the sign-in of one provider, rendered from its engine's `accounts` hook.
  import { onDestroy, onMount } from 'svelte';
  import { copyText } from '#lib/clipboard.js';
  import { getProviderAccounts, providerAccountAction } from '#lib/api.js';
  import Icon from './Icon.svelte';

  let { provider, label } = $props();

  let info = $state(null);       // { available, note, accounts, addable, hint }
  let error = $state('');
  let notice = $state('');
  let menu = $state(null);       // account id whose menu is open
  let login = $state(null);      // snapshot of the flow in flight
  let input = $state('');
  let adding = $state(undefined);
  let poll = null;

  const act = (body) => providerAccountAction(provider, body);

  async function load(fresh = false) {
    try { info = await getProviderAccounts(provider, fresh); error = ''; } catch (e) { info = null; error = e.message; }
  }
  onMount(() => load());
  function stopPoll() { if (poll) { clearInterval(poll); poll = null; } }
  onDestroy(() => { stopPoll(); if (login?.id && !login.done) act({ action: 'login-cancel', id: login.id }); });

  const LABEL = { ready: 'Signed in', not_ready: 'Not signed in', invalid: 'Invalid', unknown: 'Status unknown' };
  const nameOf = (id) => info?.accounts?.find((a) => a.id === id)?.label || id;
  const expiry = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null; };

  async function start(account, apiKey = false) {
    menu = null;
    notice = '';
    input = '';
    if (login?.id && !login.done) await act({ action: 'login-cancel', id: login.id });
    login = { account, starting: true };
    const r = await act({ action: 'login', account, apiKey });
    if (!r.ok) { login = null; notice = r.data?.error || 'Could not start the sign-in.'; return; }
    login = r.data.login;
    stopPoll();
    poll = setInterval(async () => {
      if (!login?.id) return;
      const s = await act({ action: 'login-status', id: login.id });
      if (!s.ok) { stopPoll(); return; }
      login = s.data.login;
      if (login.done) {
        stopPoll();
        if (login.ok) { notice = `${nameOf(account)}: signed in.`; await load(true); }
      }
    }, 1500);
  }

  async function send() {
    if (!login?.id || !input.trim()) return;
    const r = await act({ action: 'login-input', id: login.id, text: input });
    input = '';
    if (r.ok) login = r.data.login;
  }

  async function cancel() {
    stopPoll();
    const id = login?.id;
    login = null;
    if (id) await act({ action: 'login-cancel', id });
  }

  async function logout(account) {
    menu = null;
    const r = await act({ action: 'logout', account });
    notice = r.ok ? `${nameOf(account)}: signed out.` : (r.data?.error || r.data?.message || 'Sign-out failed.');
    await load(true);
  }

  const flowFor = (id) => login && login.account === id;
  const rows = $derived(info?.accounts
    ? [...info.accounts, ...(login && !info.accounts.some((a) => a.id === login.account) ? [{ id: login.account, label: login.account, status: 'not_ready', login: true }] : [])]
    : []);
</script>

<svelte:window onclick={(e) => { if (menu !== null && !e.target.closest?.('.menu, .menu-btn')) menu = null; }} />

<h2 class="section">{label}</h2>
{#if notice}<p class="notice" role="status">{notice}</p>{/if}
{#if error}
  <p class="hint">Could not read its accounts: {error}</p>
{:else if !info}
  <p class="sub waiting"><Icon name="queued" size={13} /> Checking…</p>
{:else if !info.available}
  <p class="hint">{info.note || 'Not available on this machine.'}</p>
{:else}
  <div class="list">
    {#each rows as v (v.id)}
      <div class="card">
        <div class="row">
          <div class="avatar"><Icon name="zap" size={15} /></div>
          <div class="who">
            <div class="title"><strong>{v.label || v.id}</strong></div>
            <span class={v.status === 'ready' ? 'meta' : 'warn'}>{LABEL[v.status] || v.status}{#if v.detail} · {v.detail}{/if}</span>
          </div>
          <div class="acts">
            {#if v.status !== 'ready' && v.login !== false && !flowFor(v.id)}
              <button class="btn primary" onclick={() => start(v.id)}>Sign in</button>
            {/if}
            {#if v.login !== false || v.apiKey || v.logout}
              <button class="btn ghost menu-btn" aria-label="Actions for {v.label || v.id}" aria-haspopup="menu"
                      onclick={() => (menu = menu === v.id ? null : v.id)}><Icon name="menu" size={16} /></button>
            {/if}
          </div>
          {#if menu === v.id}
            <div class="menu" role="menu">
              {#if v.login !== false}<button role="menuitem" onclick={() => start(v.id)}>{v.status === 'ready' ? 'Sign in again' : 'Sign in'}</button>{/if}
              {#if v.apiKey}<button role="menuitem" onclick={() => start(v.id, true)}>Use an API key</button>{/if}
              {#if v.logout}<button role="menuitem" class="danger" onclick={() => logout(v.id)}>Sign out</button>{/if}
            </div>
          {/if}
        </div>

        {#if flowFor(v.id)}
          <div class="auth">
            {#if login.starting}
              <p class="sub waiting"><Icon name="queued" size={13} /> Starting…</p>
            {:else if login.done}
              <p class="sub">{login.ok ? 'Signed in.' : 'The sign-in ended before completing.'} <button class="link" onclick={cancel}>Close</button></p>
            {:else if login.needsKey}
              <p class="sub">API key for <b>{v.label || v.id}</b>. It is stored on the machine that runs hooked.</p>
              <div class="urlrow">
                <input class="pick" type="password" autocomplete="off" bind:value={input} placeholder="API key…"
                       onkeydown={(e) => e.key === 'Enter' && send()} />
                <button class="btn" onclick={send} disabled={!input.trim()}>Save</button>
              </div>
            {:else if login.url}
              <p class="sub">Open this link, sign in, and approve{#if expiry(login.expiresAt)} (before {expiry(login.expiresAt)}){/if}:</p>
              <div class="urlrow">
                <a class="url" href={login.url} target="_blank" rel="noreferrer noopener">{login.url}</a>
                <button class="btn" onclick={() => copyText(login.url)}><Icon name="copy" size={14} /> Copy</button>
              </div>
              {#if login.needsPaste}
                <p class="sub">Paste the code shown after you approve:</p>
                <div class="urlrow">
                  <input class="pick" bind:value={input} placeholder="code…" onkeydown={(e) => e.key === 'Enter' && send()} />
                  <button class="btn" onclick={send} disabled={!input.trim()}>Submit</button>
                </div>
              {:else}
                <p class="sub waiting"><Icon name="queued" size={13} /> Waiting for authorization…</p>
              {/if}
            {:else}
              <p class="sub waiting"><Icon name="queued" size={13} /> Waiting for {label}…</p>
            {/if}
            {#if login.output && !login.starting && (login.done ? !login.ok : !login.url && !login.needsKey)}
              <pre class="raw">{login.output}</pre>
            {/if}
            {#if !login.done && !login.starting}<button class="link danger" onclick={cancel}>Cancel sign-in</button>{/if}
          </div>
        {/if}
      </div>
    {/each}
  </div>
  {#if info.addable?.length}
    <div class="urlrow add">
      <select class="pick" bind:value={adding}>
        <option value={undefined}>Add a provider…</option>
        {#each info.addable.filter((k) => !rows.some((x) => x.id === k)) as k (k)}<option value={k}>{k}</option>{/each}
      </select>
      <button class="btn" disabled={!adding || !!(login && !login.done)} onclick={() => { const k = adding; adding = undefined; start(k); }}>Sign in</button>
    </div>
  {/if}
  {#if info.hint}<p class="hint">{info.hint}</p>{/if}
{/if}

<style>
  h2.section { margin: var(--space-22) 0 var(--space-12); font-size: var(--t-body); font-weight: 700; }
  .notice { margin: 0 0 var(--space-12); padding: var(--space-8) var(--space-11); border-radius: var(--radius-9); background: var(--bg2); border: 1px solid var(--border); color: var(--muted); font-size: var(--t-ui); overflow-wrap: anywhere; }
  .list { display: flex; flex-direction: column; gap: var(--space-8); }
  /* overflow: the global .card clips, which hid the actions menu below the card. */
  .card { position: relative; overflow: visible; cursor: default; border: 1px solid var(--border); border-radius: var(--radius-12); background: var(--bg2); padding: var(--space-10) var(--space-12); }
  .row { display: flex; align-items: center; gap: var(--space-11); }
  .avatar { width: 36px; height: 36px; border-radius: var(--radius-round); flex: none; background: var(--chip); color: var(--muted); display: flex; align-items: center; justify-content: center; }
  .who { display: flex; flex-direction: column; gap: var(--space-2); min-width: 0; flex: 1 1 auto; }
  .title strong { font-size: var(--t-body); }
  .meta { font-size: var(--t-meta); color: var(--muted); }
  .warn { font-size: var(--t-meta); color: var(--attention); font-weight: 600; }
  .acts { display: flex; align-items: center; gap: var(--space-6); flex: none; }
  .btn { display: inline-flex; align-items: center; justify-content: center; gap: var(--space-6); padding: var(--space-7) var(--space-11); border: 1px solid var(--border); border-radius: var(--radius-10); background: var(--bg2); color: var(--text); font-size: var(--t-ui); font-weight: 600; cursor: pointer; white-space: nowrap; }
  .btn:hover:not(:disabled) { background: var(--hover); }
  .btn:disabled { opacity: .5; cursor: default; }
  .btn.primary { background: var(--accent); color: var(--accent-fg); border-color: transparent; }
  .btn.ghost { border-color: transparent; background: none; color: var(--muted); padding: var(--space-6); }
  .link { background: none; border: none; color: var(--muted); font-size: var(--t-ui); cursor: pointer; padding: 0; text-decoration: underline; }
  .link.danger { color: var(--attention); margin-top: var(--space-10); }
  .menu { position: absolute; right: 8px; top: 48px; z-index: 5; min-width: 200px; padding: var(--space-4); display: flex; flex-direction: column; background: var(--bg); border: 1px solid var(--border); border-radius: var(--radius-10); box-shadow: 0 8px 24px rgba(0, 0, 0, .25); }
  .menu button { text-align: left; background: none; border: none; color: var(--text); font-size: var(--t-ui); padding: var(--space-8) var(--space-10); border-radius: var(--radius-7); cursor: pointer; }
  .menu button:hover { background: var(--hover); }
  .menu button.danger { color: var(--attention); }
  .auth { margin-top: var(--space-10); border-top: 1px solid var(--border); padding-top: var(--space-10); }
  .sub { margin: 0; color: var(--muted); font-size: var(--t-ui); line-height: 1.5; }
  .urlrow { display: flex; gap: var(--space-8); align-items: center; margin: var(--space-8) 0; }
  .url { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; font-family: var(--mono); font-size: var(--t-meta); color: var(--accent); }
  .pick { flex: 1 1 auto; min-width: 0; padding: var(--space-8) var(--space-11); border: 1px solid var(--border); border-radius: var(--radius-9); background: var(--bg2); color: var(--text); font-size: var(--t-ui); }
  .pick:focus { outline: none; border-color: var(--accent); }
  .waiting { display: inline-flex; align-items: center; gap: var(--space-6); }
  .raw { margin: var(--space-8) 0 0; padding: var(--space-10); background: var(--bg3); border-radius: var(--radius-8); font-family: var(--mono); font-size: var(--t-meta); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 180px; overflow-y: auto; color: var(--muted); }
  .add { margin: var(--space-12) 0 var(--space-6); }
  .hint { margin: 0 0 var(--space-8); font-size: var(--t-meta); color: var(--muted); line-height: 1.5; }
</style>
