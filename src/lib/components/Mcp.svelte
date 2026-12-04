<script>
  import { copyText } from '#lib/clipboard.js';
  import { onDestroy, untrack } from 'svelte';
  import { getMcpServers, mcpAction } from '#lib/api.js';
  import { data } from '#lib/state.svelte.js';
  import { providerInfo } from '#lib/providers.js';
  import Icon from './Icon.svelte';

  // MCP scopes are per-directory, so the lens is pinned to the session's own project — there is
  // no picker to get wrong. The provider's engine picks the flavour: 'pi' = pi's mcp.json, signed in
  // through `pi mcp login` (which opens the browser itself), none = the agent
  // keeps its MCP config to itself (ACP agents get hooked's own server injected at launch).
  // The same goes for the account: a session on a connection profile with an account of its own
  // sees that account's servers and connectors, not the default account's (Claude only).
  // `node`: the session runs on another machine (multi-machine hub). The lens then reads that
  // machine's config through /n/<node>, read-only: a machine never lets its hub change its MCP
  // servers or credentials (extensions/node/server/filter.js), so no action is offered.
  let { project = '', provider = 'claude', profile = '', profileLabel = '', node = '', nodeLabel = '' } = $props();
  const remote = $derived(!!node);
  const kind = $derived(providerInfo(provider, data.providerList).mcpKind ?? (provider === 'claude' ? 'claude' : null));
  const isPi = $derived(kind === 'pi');
  const agentLbl = $derived(providerInfo(provider, data.providerList).label);

  let res = $state(null);          // { cwd, servers, diagnostics, error }
  let loading = $state(true);
  let busy = $state('');           // name of the server a logout/detail call is running for
  let details = $state({});        // name -> detail fields, lazily fetched
  let open = $state(null);         // name of the expanded row
  let login = $state(null);        // { id, name, url, done, needsPaste, output, exitCode }
  let redirect = $state('');
  let notice = $state('');
  let poll = null;
  // Édition pi : formulaire add/edit (pi n'a pas de `pi mcp add`, on édite les mcp.json).
  let editor = $state(null);        // { name, scope, json, originalName } | null
  let editorError = $state('');

  const RANK = { legacy: 0, needs_auth: 0, failed: 1, pending: 2, configured: 2, connected: 3, injected: 3, disabled: 4 };
  // Anything needing a human first: this lens exists to fix broken auth, not to admire what works.
  const servers = $derived([...(res?.servers || [])]
    .sort((a, b) => (RANK[a.state] ?? 9) - (RANK[b.state] ?? 9) || a.name.localeCompare(b.name)));
  const broken = $derived(servers.filter((s) => s.state === 'needs_auth' || s.state === 'failed').length);
  const legacy = $derived(servers.filter((s) => s.state === 'legacy'));

  const STATE_UI = {
    connected: { icon: 'check', color: 'var(--success)', label: 'Connected' },
    needs_auth: { icon: 'warning', color: 'var(--warn)', label: 'Needs authentication' },
    failed: { icon: 'close', color: 'var(--attention)', label: 'Failed' },
    pending: { icon: 'clock', color: 'var(--muted)', label: 'Pending approval' },
    configured: { icon: 'dot', color: 'var(--muted)', label: 'Configured' },
    disabled: { icon: 'idle', color: 'var(--muted)', label: 'Disabled for this project' },
    legacy: { icon: 'warning', color: 'var(--warn)', label: 'Old config.toml, ignored by pi 1.6' },
    // Added by hooked to the session (shared across accounts, or dedicated to this profile): not
    // health-checked here, since `claude mcp list` does not know it.
    injected: { icon: 'link', color: 'var(--muted)', label: 'Added by hooked' },
  };
  const stateUi = (s) => STATE_UI[s] || { icon: 'dot', color: 'var(--muted)', label: s };

  // Paints the last known list at once, then waits for the live health check, which can take
  // 30 s when a server is unreachable. Pi: no cache, first the config alone, then the
  // HTTP health check (`check=1`).
  async function load(dir = project, prof = profile, mach = node) {
    const stale = () => dir !== project || prof !== profile || mach !== node;
    loading = true;
    open = null;
    details = {};
    const hit = await getMcpServers(dir, !isPi, provider, false, prof, mach || null).catch(() => null);
    if (stale()) return;
    if (hit) res = hit;
    else if (res?.cwd !== dir) res = null;
    let fresh;
    try { fresh = await getMcpServers(dir, false, provider, isPi, prof, mach || null); } catch (_) { fresh = { servers: [], diagnostics: [], error: 'request failed' }; }
    if (stale()) return;
    res = fresh;
    loading = false;
  }

  async function toggleDetails(name) {
    if (open === name) { open = null; return; }
    open = name;
    // A server hooked adds is not known to the CLI: there is no `claude mcp get` for it, and the
    // row already carries everything worth showing.
    if (details[name] || servers.find((s) => s.name === name)?.injected) return;
    busy = name;
    const r = await mcpAction({ action: 'get', cwd: project, name, provider, profile }, node || null);
    if (r.ok) details = { ...details, [name]: isPi ? r.data : r.data.detail };
    busy = '';
  }

  // ---------- gestion des serveurs pi (mcp.json) ----------

  function openEditor(s = null) {
    editorError = '';
    if (s) {
      const d = details[s.name];
      const raw = d?.raw || { ...(d?.url ? { url: d.url, type: s.transport } : { command: d?.command, args: d?.args, env: d?.env }), ...(d?.headers ? { headers: d.headers } : {}), ...(s.enabled === false ? { enabled: false } : {}) };
      editor = { name: s.name, scope: s.scope, originalName: s.name, json: JSON.stringify(raw, null, 2) };
    } else {
      editor = { name: '', scope: 'project', originalName: null, json: '{\n  "command": "…",\n  "args": []\n}\n' };
    }
  }

  async function saveEditor() {
    if (!editor) return;
    editorError = '';
    let config;
    try { config = JSON.parse(editor.json); } catch (e) { editorError = `Invalid JSON: ${e.message}`; return; }
    busy = editor.originalName || editor.name;
    const r = await mcpAction({ action: 'save', cwd: project, name: editor.name, scope: editor.scope, provider, config }, node || null);
    busy = '';
    if (!r.ok) { editorError = r.data?.error || 'Save failed.'; return; }
    if (editor.originalName && editor.originalName !== editor.name) {
      await mcpAction({ action: 'remove', cwd: project, name: editor.originalName, scope: editor.scope, provider }, node || null);
    }
    editor = null;
    notice = `Saved ${r.data.name} in ${r.data.scope} scope (${r.data.file}).`;
    await load();
  }

  async function removeServer(s) {
    if (!confirm(`Remove MCP server “${s.name}” from ${s.scope} scope?`)) return;
    busy = s.name;
    const r = await mcpAction({ action: 'remove', cwd: project, name: s.name, scope: s.scope, provider }, node || null);
    busy = '';
    notice = r.ok ? `Removed ${s.name} (${r.data.file}).` : (r.data?.error || `Remove failed for ${s.name}.`);
    await load();
  }

  async function toggleEnabled(s) {
    busy = s.name;
    const d = details[s.name];
    const raw = d?.raw || {};
    const config = { ...raw, enabled: s.state !== 'disabled' ? false : undefined };
    if (config.enabled === undefined) delete config.enabled;
    const r = await mcpAction({ action: 'save', cwd: project, name: s.name, scope: s.scope, provider, config }, node || null);
    busy = '';
    notice = r.ok ? `${s.name} ${s.state === 'disabled' ? 'enabled' : 'disabled'}.` : (r.data?.error || 'Toggle failed.');
    await load();
  }

  // Migrates the [[mcp.servers]] of the old ~/.pi/config.toml to ~/.pi/agent/mcp.json.
  async function migrateLegacy() {
    busy = 'legacy';
    const r = await mcpAction({ action: 'migrate-legacy', cwd: project, provider }, node || null);
    busy = '';
    notice = r.ok && r.data.migrated?.length
      ? `Migrated ${r.data.migrated.length} server(s) to ${r.data.file}: ${r.data.migrated.join(', ')}.`
      : (r.ok ? 'Nothing to migrate.' : (r.data?.error || 'Migration failed.'));
    await load();
  }

  async function logout(name) {
    busy = name;
    const r = await mcpAction({ action: 'logout', cwd: project, name, profile, provider }, node || null);
    busy = '';
    notice = r.ok ? `Cleared credentials for ${name}.` : `Logout failed for ${name}.`;
    await load();
  }

  function stopPoll() { if (poll) { clearInterval(poll); poll = null; } }

  async function reauth(name) {
    notice = '';
    redirect = '';
    login = { id: null, name, url: null, done: false, needsPaste: false, output: '', starting: true };
    const r = await mcpAction({ action: 'login', cwd: project, name, profile, provider }, node || null);
    if (!r.ok) { login = null; notice = r.data?.error || `Could not start login for ${name}.`; return; }
    login = r.data.login;
    // The CLI holds the flow open until the OAuth callback lands (or the redirect URL is pasted),
    // so the page has to watch that process rather than the login call's return value.
    stopPoll();
    poll = setInterval(async () => {
      if (!login?.id) return;
      const s = await mcpAction({ action: 'login-status', id: login.id }, node || null);
      if (!s.ok) { stopPoll(); return; }
      login = s.data.login;
      if (login.done) { stopPoll(); await load(); }
    }, 1500);
  }

  async function sendRedirect() {
    if (!login?.id || !redirect.trim()) return;
    const r = await mcpAction({ action: 'login-input', id: login.id, text: redirect }, node || null);
    redirect = '';
    if (r.ok) login = r.data.login;
  }

  async function cancelLogin() {
    stopPoll();
    if (login?.id) await mcpAction({ action: 'login-cancel', id: login.id }, node || null);
    login = null;
    await load();
  }

  function closeLogin() { stopPoll(); login = null; }

  // SessionDetail swaps the `id` prop instead of remounting, so the lens has to refetch when the
  // project underneath it changes.
  $effect(() => {
    const dir = project;  // tracked deps read BEFORE any guard (Svelte 5 trap)
    const account = profile;
    const mach = node;
    untrack(() => { stopPoll(); login = null; load(dir, account, mach); });
  });
  onDestroy(stopPoll);
</script>

<div class="mcp">
  <div class="mcp-head">
    <div>
      <h2>MCP</h2>
      <p class="sub">
        {#if !kind}
          {agentLbl} keeps its MCP configuration to itself: hooked cannot list it. hooked's own MCP
          server is handed to every session it launches.
        {:else if isPi}
          Servers {agentLbl} can reach from <code>{project || 'the user scope'}</code> (config
          <code>~/.pi/agent/mcp.json</code> + <code>.pi/mcp.json</code>), HTTP health-checked live.
          Stdio servers stay « configured ». Add, edit, enable, disable or remove them here.
        {:else}
          Servers Claude Code can reach from <code>{project || 'the user scope'}</code>{#if profileLabel}{' for the '}<b>{profileLabel}</b>{' profile'}{/if}, health-checked
          live. Re-authenticate one here instead of running <code>/mcp</code> in a terminal.
        {/if}
        {#if remote && kind}
          <br />Read only: these servers are on machine <b>{nodeLabel || node}</b>, which manages them itself.
        {/if}
      </p>
    </div>
    <div class="count" class:bad={broken > 0}>{broken > 0 ? `${broken} to fix` : servers.length}</div>
  </div>

  <div class="bar">
    <button class="btn" onclick={() => load()} disabled={loading}>
      <Icon name={loading ? 'queued' : 'refresh'} size={14} /> {loading ? 'Checking…' : 'Refresh'}
    </button>
    {#if isPi && !remote}
      <button class="btn" onclick={() => openEditor()} disabled={!!login}>
        <Icon name="plus" size={14} /> Add server
      </button>
    {/if}
  </div>

  {#if isPi && editor && !remote}
    <div class="editor">
      <div class="auth-head">
        <strong><Icon name="pencil" size={14} /> {editor.originalName ? `Edit “${editor.originalName}”` : 'Add an MCP server'}</strong>
        <button class="link" onclick={() => { editor = null; }}>Close</button>
      </div>
      <div class="ed-grid">
        <label class="ed-field">Name
          <input class="pick" bind:value={editor.name} placeholder="my-server" />
        </label>
        <label class="ed-field">Scope
          <select class="pick" bind:value={editor.scope}>
            <option value="project">Project (.pi/mcp.json)</option>
            <option value="user">User (~/.pi/agent/mcp.json)</option>
          </select>
        </label>
      </div>
      <p class="sub">Config JSON — stdio: <code>{"command","args","env"}</code> · http: <code>{"url","headers","type"}</code> · <code>"enabled": false</code> to disable.</p>
      <textarea class="ed-json" bind:value={editor.json} spellcheck="false"></textarea>
      {#if editorError}<p class="sub" style="color:var(--attention)">{editorError}</p>{/if}
      <div class="urlrow">
        <button class="btn" onclick={saveEditor} disabled={!editor.name.trim() || busy === editor.name}>
          <Icon name="check" size={14} /> Save
        </button>
        <button class="link" onclick={() => { editor = null; }}>Cancel</button>
      </div>
    </div>
  {/if}

  {#if notice}
    <p class="notice">{notice}</p>
  {/if}
  {#if res?.note}
    <p class="notice">{res.note}</p>
  {/if}

  {#if isPi && legacy.length && !remote}
    <div class="legacy">
      <span>
        <Icon name="warning" size={14} color="var(--warn)" />
        {legacy.length} server(s) in an old <code>config.toml</code>: pi 1.6 no longer reads it, so they are inactive.
      </span>
      <button class="btn" onclick={migrateLegacy} disabled={busy === 'legacy'}>
        <Icon name="refresh" size={14} /> Migrer vers <code>~/.pi/agent/mcp.json</code>
      </button>
    </div>
  {/if}

  {#if res?.error}
    <p class="empty">{res.error}</p>
  {:else if loading && !res}
    <p class="empty">Checking MCP server health…</p>
  {:else if !servers.length}
    <p class="empty">No MCP server configured for this project.</p>
  {:else}
    <div class="list">
      <!-- Keyed by origin too: the account and hooked can both have a server of the same name, and a
           duplicate key would break the list. -->
      {#each servers as s (`${s.injected ? 'hooked' : 'cli'}:${s.name}`)}
        {@const ui = stateUi(s.state)}
        <div class="card" class:off={s.state === 'disabled'} style="--st:{ui.color}">
          <div class="row">
            <span class="st" title={s.status}><Icon name={ui.icon} size={15} color={ui.color} /></span>
            <div class="idcol">
              <div class="name">
                {s.name}
                <span class="chip">{s.scopeLabel}</span>
                <span class="chip">{s.transport}</span>
                {#if s.clash}<span class="chip clash" title="This account already has a server of the same name: which of the two a session gets is not decided here">same name as the account's</span>{/if}
              </div>
              <div class="target" title={s.target}>{s.target}</div>
            </div>
            <div class="acts">
              {#if !remote}
              {#if s.authable}
                <button class="btn" onclick={() => reauth(s.name)} disabled={!!login && !login.done}>
                  <Icon name="lock" size={14} /> {s.state === 'connected' ? 'Reauth' : 'Authenticate'}
                </button>
                {#if s.state === 'connected'}
                  <button class="btn" onclick={() => logout(s.name)} disabled={busy === s.name}>Logout</button>
                {/if}
              {/if}
              {#if isPi}
                <button class="btn" onclick={() => toggleEnabled(s)} disabled={busy === s.name || !!editor}>
                  {s.state === 'disabled' ? 'Enable' : 'Disable'}
                </button>
                <button class="btn ghost" onclick={async () => { if (!details[s.name]) await toggleDetails(s.name); openEditor(s); }} title="Edit" disabled={busy === s.name}>
                  <Icon name="pencil" size={14} />
                </button>
                {#if s.state !== 'legacy'}
                  <button class="btn ghost" onclick={() => removeServer(s)} title="Remove" disabled={busy === s.name}>
                    <Icon name="trash" size={14} />
                  </button>
                {/if}
              {/if}
              <button class="btn ghost" onclick={() => toggleDetails(s.name)} title="Details">
                <Icon name={open === s.name ? 'chevron-down' : 'chevron-right'} size={14} />
              </button>
              {/if}
            </div>
          </div>
          {#if login?.name === s.name}
            <div class="auth">
              <div class="auth-head">
                <strong><Icon name="lock" size={14} /> Authorize “{login.name}”</strong>
                <button class="link" onclick={closeLogin}>Close</button>
              </div>
              {#if login.starting}
                <p class="sub">Starting the login flow…</p>
              {:else if login.done && login.outOfBand && login.url}
                <p class="sub">Approve the connection on claude.ai, then hit Refresh:</p>
                <div class="urlrow">
                  <a class="url" href={login.url} target="_blank" rel="noreferrer noopener">{login.url}</a>
                  <button class="btn" onclick={() => copyText(login.url)}>
                    <Icon name="copy" size={14} /> Copy
                  </button>
                </div>
                <p class="sub">The connector reports as authenticated once claude.ai has it — this page will not notice on its own.</p>
              {:else if login.done}
                <p class="sub">
                  {login.exitCode === 0 ? 'Login flow finished. The list has been refreshed.' : 'Login flow ended before completing.'}
                </p>
              {:else if login.url}
                <p class="sub">{isPi ? 'pi opened this URL in your browser. Approve the connection there, or open it here:' : 'Open this URL in your browser and approve the connection:'}</p>
                <div class="urlrow">
                  <a class="url" href={login.url} target="_blank" rel="noreferrer noopener">{login.url}</a>
                  <button class="btn" onclick={() => copyText(login.url)}>
                    <Icon name="copy" size={14} /> Copy
                  </button>
                </div>
                {#if login.needsPaste}
                  <p class="sub">{isPi ? 'If the browser cannot reach the hooked machine, paste the URL it was redirected to:' : 'This server finishes the flow locally. Paste the URL you were redirected to:'}</p>
                  <div class="urlrow">
                    <input class="pick" bind:value={redirect} placeholder="http://localhost:…/callback?code=…"
                           onkeydown={(e) => e.key === 'Enter' && sendRedirect()} />
                    <button class="btn" onclick={sendRedirect} disabled={!redirect.trim()}>Submit</button>
                  </div>
                {:else}
                  <p class="sub waiting"><Icon name="queued" size={13} /> Waiting for authorization…</p>
                {/if}
              {:else}
                <p class="sub">No authorization URL was produced. Raw output:</p>
              {/if}
              {#if login.output && (login.done ? login.exitCode !== 0 : !login.url)}
                <pre class="raw">{login.output}</pre>
              {/if}
              {#if !login.done}<button class="link danger" onclick={cancelLogin}>Cancel</button>{/if}
            </div>
          {/if}
          {#if open === s.name}
            <div class="det">
              {#if s.injected}
                {#each [['Scope', s.scope === 'common' ? 'Common to every account (mcp-common.json)' : 'Dedicated to this profile'], ['Type', s.transport], ['Target', s.target]] as [k, v]}
                  {#if v}<div class="dl"><span>{k}</span><code>{v}</code></div>{/if}
                {/each}
                <span class="sub">Added by hooked when the session starts, so the CLI does not list it and it is not health-checked here.</span>
              {:else if busy === s.name && !details[s.name]}
                <span class="sub">Loading…</span>
              {:else if details[s.name]}
                {@const d = details[s.name]}
                {#if isPi}
                  {#each [
                    ['Scope', d.scopeLabel || d.scope],
                    ['State', d.state],
                    ['Transport', d.transport],
                    ['URL', d.url],
                    ['Command', d.command],
                    ['Args', d.args ? JSON.stringify(d.args) : null],
                    ['Environment', d.env ? JSON.stringify(d.env) : null],
                    ['Headers', d.headers ? JSON.stringify(d.headers) : null],
                    ['Enabled', d.enabled === false ? 'false' : 'true'],
                  ] as [k, v]}
                    {#if v}<div class="dl"><span>{k}</span><code>{v}</code></div>{/if}
                  {/each}
                {:else}
                  {#each [['Scope', d.scopeLabel], ['Status', d.status], ['Type', d.type], ['URL', d.url], ['Command', d.command], ['Args', d.args], ['Environment', d.env]] as [k, v]}
                    {#if v}<div class="dl"><span>{k}</span><code>{v}</code></div>{/if}
                  {/each}
                {/if}
              {/if}
            </div>
          {/if}
        </div>
      {/each}
    </div>
  {/if}

  {#if res?.diagnostics?.length || res?.warnings?.length}
    <div class="diag">
      <strong><Icon name="warning" size={14} color="var(--warn)" /> Config diagnostics</strong>
      <pre>{[...(res.diagnostics || []), ...(res.warnings || []).map((w) => 'mcp-common.json: ' + w)].join('\n')}</pre>
    </div>
  {/if}
</div>

<style>
  .mcp { padding: var(--space-10) 0 var(--space-60); }
  .mcp-head { display: flex; align-items: flex-start; gap: var(--space-16); margin-bottom: var(--space-18); }
  .mcp-head > div:first-child { flex: 1 1 auto; }
  h2 { font-size: var(--t-title); line-height: var(--lh-title); margin: 0 0 var(--space-4); letter-spacing: -.01em; }
  .sub { margin: 0; color: var(--muted); font-size: var(--t-ui); line-height: 1.5; }
  .sub code { background: var(--bg3); padding: 1px var(--space-5); border-radius: var(--radius-5); font-size: var(--t-meta); }
  .count { flex: none; font-weight: 700; font-size: var(--t-title); line-height: var(--lh-title); background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius-12); padding: var(--space-8) var(--space-14); color: var(--accent); }
  .count.bad { color: var(--warn); border-color: var(--warn); }

  .bar { display: flex; gap: var(--space-8); margin: 0 0 var(--space-16); flex-wrap: wrap; }
  .pick { flex: 1 1 260px; min-width: 0; padding: var(--space-9) var(--space-13); border: 1px solid var(--border); border-radius: var(--radius-10); background: var(--bg2); color: var(--text); font-size: var(--t-body); }
  .pick:focus { outline: none; border-color: var(--accent); }
  .btn { display: inline-flex; align-items: center; gap: var(--space-6); padding: var(--space-8) var(--space-12); border: 1px solid var(--border); border-radius: var(--radius-10); background: var(--bg2); color: var(--text); font-size: var(--t-ui); font-weight: 600; cursor: pointer; white-space: nowrap; }
  .btn:hover:not(:disabled) { background: var(--hover); }
  .btn:disabled { opacity: .5; cursor: default; }
  .btn.ghost { border-color: transparent; background: none; color: var(--muted); }
  .link { background: none; border: none; color: var(--muted); font-size: var(--t-ui); cursor: pointer; padding: 0; text-decoration: underline; }
  .link.danger { color: var(--attention); margin-top: var(--space-10); }

  .notice { margin: 0 0 var(--space-14); padding: var(--space-9) var(--space-12); border-radius: var(--radius-9); background: var(--bg2); border: 1px solid var(--border); color: var(--muted); font-size: var(--t-ui); }
  .empty { color: var(--muted); text-align: center; padding: var(--space-40) 0; }

  .editor { margin: 0 0 var(--space-16); padding: var(--space-12) var(--space-13); border: 1px solid var(--accent); border-radius: var(--radius-10); background: color-mix(in srgb, var(--accent) 6%, var(--bg2)); }
  .ed-grid { display: flex; gap: var(--space-10); margin: var(--space-8) 0; flex-wrap: wrap; }
  .ed-field { display: flex; flex-direction: column; gap: var(--space-4); font-size: var(--t-meta); color: var(--muted); flex: 1 1 180px; }
  .ed-json { width: 100%; min-height: 140px; margin-top: var(--space-8); padding: var(--space-10); border: 1px solid var(--border); border-radius: var(--radius-8); background: var(--bg3); color: var(--text); font-family: var(--mono); font-size: var(--t-meta); resize: vertical; box-sizing: border-box; }
  .ed-json:focus { outline: none; border-color: var(--accent); }

  .auth { border-top: 1px solid var(--accent); background: color-mix(in srgb, var(--accent) 6%, var(--bg2)); padding: var(--space-12) var(--space-13); }
  .auth-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: var(--space-8); }
  .auth-head strong { display: inline-flex; align-items: center; gap: var(--space-7); font-size: var(--t-body); }
  .urlrow { display: flex; gap: var(--space-8); align-items: center; margin: var(--space-8) 0; }
  .url { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; font-family: var(--mono); font-size: var(--t-meta); color: var(--accent); }
  .waiting { display: inline-flex; align-items: center; gap: var(--space-6); }
  .raw { margin: var(--space-8) 0 0; padding: var(--space-10); background: var(--bg3); border-radius: var(--radius-8); font-family: var(--mono); font-size: var(--t-meta); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 220px; overflow-y: auto; color: var(--muted); }

  .list { display: flex; flex-direction: column; gap: var(--space-8); }
  .card { border: 1px solid color-mix(in srgb, var(--st) 42%, var(--border)); border-radius: var(--radius-10); background: var(--bg2); overflow: hidden; }
  .card.off { opacity: .6; }
  .row { display: flex; align-items: center; gap: var(--space-11); padding: var(--space-11) var(--space-13); }
  .st { flex: none; display: inline-flex; }
  .idcol { flex: 1 1 auto; min-width: 0; }
  .name { display: flex; align-items: center; gap: var(--space-7); font-weight: 650; font-size: var(--t-body); flex-wrap: wrap; }
  .chip { font-weight: 600; font-size: var(--t-micro); text-transform: uppercase; letter-spacing: .03em; color: var(--muted); background: var(--bg3); border-radius: var(--radius-pill); padding: var(--space-2) var(--space-7); }
  .chip.clash { color: var(--warn); text-transform: none; }
  .target { color: var(--muted); font-family: var(--mono); font-size: var(--t-meta); margin-top: var(--space-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .acts { flex: none; display: flex; gap: var(--space-6); align-items: center; }

  .det { border-top: 1px solid var(--border); padding: var(--space-10) var(--space-13); display: flex; flex-direction: column; gap: var(--space-5); }
  .dl { display: flex; gap: var(--space-10); font-size: var(--t-meta); }
  .dl span { flex: none; width: 92px; color: var(--muted); }
  .dl code { font-family: var(--mono); font-size: var(--t-meta); overflow-wrap: anywhere; }

  .legacy { display: flex; align-items: center; gap: var(--space-12); flex-wrap: wrap; margin: 0 0 var(--space-14); padding: var(--space-10) var(--space-12); border: 1px solid color-mix(in srgb, var(--warn) 50%, var(--border)); border-radius: var(--radius-10); background: var(--warn-soft); font-size: var(--t-ui); color: var(--text); }
  .legacy span { display: inline-flex; align-items: center; gap: var(--space-7); flex: 1 1 320px; }
  .legacy code { background: var(--bg3); padding: 1px var(--space-5); border-radius: var(--radius-5); font-size: var(--t-meta); }

  .diag { margin-top: var(--space-20); border: 1px solid color-mix(in srgb, var(--warn) 50%, var(--border)); border-radius: var(--radius-10); background: var(--warn-soft); padding: var(--space-12) var(--space-14); }
  .diag strong { display: inline-flex; align-items: center; gap: var(--space-7); font-size: var(--t-ui); }
  .diag pre { margin: var(--space-8) 0 0; font-family: var(--mono); font-size: var(--t-meta); white-space: pre-wrap; overflow-wrap: anywhere; color: var(--muted); }
</style>
