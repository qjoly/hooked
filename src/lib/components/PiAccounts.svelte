<script>
  // Accounts modal: the model providers pi is signed in to (server/piAccounts.js).
  import { onDestroy, onMount } from 'svelte';
  import { copyText } from '#lib/clipboard.js';
  import { getPiAccounts, piAccountAction } from '#lib/api.js';
  import Icon from './Icon.svelte';

  let profiles = $state(null);
  let notice = $state('');
  let menu = $state(null);       // `${profile}:${provider}`
  let login = $state(null);      // snapshot of the flow in flight
  let input = $state('');
  let adding = $state({});       // profile key -> provider picked in the "Add" select
  let poll = null;

  async function load(fresh = false) {
    try { profiles = (await getPiAccounts(fresh)).profiles; } catch (_) { profiles = []; }
  }
  onMount(() => load());
  function stopPoll() { if (poll) { clearInterval(poll); poll = null; } }
  onDestroy(() => { stopPoll(); if (login?.id && !login.done) piAccountAction({ action: 'login-cancel', id: login.id }); });

  const LABEL = { ready: 'Ready', not_ready: 'Not signed in', invalid: 'Invalid' };

  async function start(profile, provider, apiKey = false) {
    menu = null;
    notice = '';
    input = '';
    if (login?.id && !login.done) await piAccountAction({ action: 'login-cancel', id: login.id });
    login = { profile, provider, starting: true };
    const r = await piAccountAction({ action: 'login', profile, provider, apiKey });
    if (!r.ok) { login = null; notice = r.data?.error || 'Could not start the sign-in.'; return; }
    login = r.data.login;
    stopPoll();
    poll = setInterval(async () => {
      if (!login?.id) return;
      const s = await piAccountAction({ action: 'login-status', id: login.id });
      if (!s.ok) { stopPoll(); return; }
      login = s.data.login;
      if (login.done) {
        stopPoll();
        if (login.exitCode === 0) { notice = `${provider}: signed in.`; await load(true); }
      }
    }, 1500);
  }

  async function send() {
    if (!login?.id || !input.trim()) return;
    const r = await piAccountAction({ action: 'login-input', id: login.id, text: input });
    input = '';
    if (r.ok) login = r.data.login;
  }

  async function cancel() {
    stopPoll();
    const id = login?.id;
    login = null;
    if (id) await piAccountAction({ action: 'login-cancel', id });
  }

  async function logout(profile, provider) {
    menu = null;
    const r = await piAccountAction({ action: 'logout', profile, provider });
    notice = r.ok ? `${provider}: signed out.` : (r.data?.error || 'Sign-out failed.');
    await load(true);
  }

  const flowFor = (p, prov) => login && login.profile === p.key && login.provider === prov;
</script>

<svelte:window onclick={(e) => { if (menu !== null && !e.target.closest?.('.menu, .menu-btn')) menu = null; }} />

{#if profiles?.length}
  <h2 class="section">pi</h2>
  {#if notice}<p class="notice" role="status">{notice}</p>{/if}
  {#each profiles as p (p.key)}
    {#if profiles.length > 1}<p class="hint"><b>{p.label}</b> · <code>{p.dir}</code></p>{/if}
    {#if !p.available}
      <p class="hint">pi is not installed here: install <code>@earendil-works/pi-coding-agent</code> to run pi sessions.</p>
    {:else}
      <div class="list">
        {#each [...p.providers, ...(login && login.profile === p.key && !p.providers.some((x) => x.id === login.provider) ? [{ id: login.provider, status: 'not_ready' }] : [])] as v (v.id)}
          <div class="card">
            <div class="row">
              <div class="avatar"><Icon name="zap" size={15} /></div>
              <div class="who">
                <div class="title"><strong>{v.id}</strong></div>
                <span class={v.status === 'ready' ? 'meta' : 'warn'}>{LABEL[v.status] || v.status}{#if v.reason === 'extension'} · through a pi extension{/if}</span>
              </div>
              <div class="acts">
                {#if v.status !== 'ready' && !flowFor(p, v.id)}
                  <button class="btn primary" onclick={() => start(p.key, v.id)}>Sign in</button>
                {/if}
                <button class="btn ghost menu-btn" aria-label="Actions for {v.id}" aria-haspopup="menu"
                        onclick={() => (menu = menu === p.key + ':' + v.id ? null : p.key + ':' + v.id)}><Icon name="menu" size={16} /></button>
              </div>
              {#if menu === p.key + ':' + v.id}
                <div class="menu" role="menu">
                  <button role="menuitem" onclick={() => start(p.key, v.id)}>{v.status === 'ready' ? 'Sign in again' : 'Sign in'}</button>
                  <button role="menuitem" onclick={() => start(p.key, v.id, true)}>Use an API key</button>
                  {#if v.status === 'ready'}<button role="menuitem" class="danger" onclick={() => logout(p.key, v.id)}>Sign out</button>{/if}
                </div>
              {/if}
            </div>

            {#if flowFor(p, v.id)}
              <div class="auth">
                {#if login.starting}
                  <p class="sub waiting"><Icon name="queued" size={13} /> Starting…</p>
                {:else if login.done}
                  <p class="sub">{login.exitCode === 0 ? 'Signed in.' : 'The sign-in ended before completing.'} <button class="link" onclick={cancel}>Close</button></p>
                {:else if login.needsKey}
                  <p class="sub">API key for <b>{v.id}</b>. It is stored in pi's <code>auth.json</code>, in this machine's home.</p>
                  <div class="urlrow">
                    <input class="pick" type="password" autocomplete="off" bind:value={input} placeholder="API key…"
                           onkeydown={(e) => e.key === 'Enter' && send()} />
                    <button class="btn" onclick={send} disabled={!input.trim()}>Save</button>
                  </div>
                {:else if login.url}
                  <p class="sub">Open this link, sign in, and approve:</p>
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
                  <p class="sub waiting"><Icon name="queued" size={13} /> Waiting for pi…</p>
                {/if}
                {#if login.output && !login.starting && (login.done ? login.exitCode !== 0 : !login.url && !login.needsKey)}
                  <pre class="raw">{login.output}</pre>
                {/if}
                {#if !login.done && !login.starting}<button class="link danger" onclick={cancel}>Cancel sign-in</button>{/if}
              </div>
            {/if}
          </div>
        {/each}
      </div>
      {#if p.known.length}
        <div class="urlrow add">
          <select class="pick" bind:value={adding[p.key]}>
            <option value={undefined}>Add a provider…</option>
            {#each p.known.filter((k) => !p.providers.some((x) => x.id === k)) as k (k)}<option value={k}>{k}</option>{/each}
          </select>
          <button class="btn" disabled={!adding[p.key] || !!(login && !login.done)} onclick={() => { const k = adding[p.key]; adding[p.key] = undefined; start(p.key, k); }}>Sign in</button>
        </div>
      {/if}
      <p class="hint">Model providers for pi sessions. A provider that only takes a key (Mistral) asks for it here.</p>
    {/if}
  {/each}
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
  .hint code { background: var(--bg3); padding: 1px var(--space-5); border-radius: var(--radius-5); font-size: var(--t-micro); }
</style>
