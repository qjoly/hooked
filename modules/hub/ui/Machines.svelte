<script>
  // The Machines page (hub module): the hooked instances this hub knows, from GET /api/hub/nodes,
  // with their state and how many of their sessions the list shows (counted from the session list,
  // whose remote sessions carry `node`). Refreshed on the live ticks (at most every 3 s) and every
  // 10 s as a safety net.
  //
  // Enrolment: "Add a machine" creates a one-time code (POST /api/hub/enroll-codes) and shows the
  // command to run on the new machine; the owner can cancel pending codes and revoke machines. Those
  // routes are the owner's: for anyone else GET /api/hub/enroll-codes answers 403 and the controls
  // stay hidden.
  //
  // V2 (multiMachineDrive): each tunnel machine gets a "cross-node" switch (POST
  // /api/hub/nodes/cross-node, owner only) letting its agent tools reach the other machines, and a
  // collapsed section lists the last cross-machine calls (GET /api/hub/journal, owner only). Both
  // stay hidden while the flag is off (the routes answer 404, `crossNode` is absent from the nodes).
  import { untrack } from 'svelte';
  import { jget, jpost } from '#lib/api.js';
  import { ui, data } from '#lib/state.svelte.js';
  import { ago } from '#lib/format.js';
  import { copyText } from '#lib/clipboard.js';
  import Icon from '#lib/components/Icon.svelte';
  import { getHubNodes, getEnrollCodes, createEnrollCode, cancelEnrollCode, revokeHubNode } from './api.js';

  const README = 'https://github.com/qjoly/hooked/blob/main/modules/hub/README.md';
  const MODES = { tunnel: 'tunnel (the node dials in)', direct: 'direct (the hub calls it)' };

  let nodes = $state(null);
  let error = $state('');
  let loadedAt = 0;

  let canManage = $state(false);
  let codes = $state([]);
  let adding = $state(false);   // the label form is open
  let label = $state('');
  let fresh = $state(null);     // { id, code, expiresAt, hubUrl, label }: the code just created, shown once
  let msg = $state('');
  let copied = $state('');      // which copy button just succeeded
  let clock = $state(Date.now());
  let journal = $state(null);   // [{ at, caller, machine, method, path, status }] | null (not available)
  let journalOpen = $state(false);

  async function load() {
    loadedAt = Date.now();
    try { nodes = (await getHubNodes()).nodes || []; error = ''; } catch (e) { error = e.message; }
  }
  async function loadCodes() {
    try { codes = (await getEnrollCodes()).codes || []; canManage = true; } catch (_) { canManage = false; codes = []; }
  }
  async function loadJournal() {
    try { journal = (await jget('/api/hub/journal?limit=100')).entries || []; } catch (_) { journal = null; }
  }
  async function toggleCrossNode(n) {
    const on = !n.crossNode;
    if (on && !confirm(`Let the agents of “${n.label || n.id}” reach the other machines (list them, read and drive their sessions through this hub)? Each machine's own rules still apply.`)) return;
    const res = await jpost('/api/hub/nodes/cross-node', { id: n.id, on });
    msg = res.ok ? '' : (res.data?.error || 'could not change the grant');
    load();
  }
  $effect(() => {
    void ui.tick;
    untrack(() => { if (Date.now() - loadedAt >= 3000) load(); });
  });
  $effect(() => {
    loadCodes();
    loadJournal();
    const t = setInterval(() => { load(); loadCodes(); loadJournal(); }, 10000);
    return () => clearInterval(t);
  });
  // The countdowns.
  $effect(() => {
    const t = setInterval(() => { clock = Date.now(); }, 1000);
    return () => clearInterval(t);
  });

  const counts = $derived(data.sessions.reduce((m, s) => {
    if (s.node) m[s.node] = (m[s.node] || 0) + 1;
    return m;
  }, {}));
  const online = $derived((nodes || []).filter((n) => n.status === 'online').length);
  const seen = (t) => {
    if (!t) return 'never';
    const ms = typeof t === 'number' ? t : Date.parse(t);
    return Number.isFinite(ms) ? ago(ms) : String(t);
  };

  // A node id from a label, by the registry's rule (lowercase letters, digits, ".", "_", "-").
  const slug = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9._-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[^a-z0-9]+|-+$/g, '').slice(0, 63);
  const left = (iso) => {
    const s = Math.max(0, Math.round((Date.parse(iso) - clock) / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  const expired = (iso) => Date.parse(iso) <= clock;
  const joinCommand = (f) => `mise run hub-join ${f.hubUrl} --code ${f.code}` + (slug(f.label) ? ` --name ${slug(f.label)}` : '');

  async function createCode() {
    msg = '';
    const res = await createEnrollCode(label.trim() || undefined);
    if (!res.ok) { msg = res.data?.error || 'could not create a code'; return; }
    fresh = { id: res.data.id, code: res.data.code, expiresAt: res.data.expiresAt, hubUrl: res.data.hubUrl, label: label.trim() };
    adding = false;
    label = '';
    loadCodes();
  }
  async function cancelCode(c) {
    const res = await cancelEnrollCode(c.id);
    if (!res.ok && res.status !== 404) msg = res.data?.error || 'could not cancel the code';
    if (fresh?.id === c.id) fresh = null;
    loadCodes();
  }
  async function revoke(n) {
    if (!confirm(`Revoke the machine “${n.label || n.id}”? Its connection closes, its token stops working, and its sessions leave the list. It can be enrolled again with a new code.`)) return;
    const res = await revokeHubNode(n.id);
    msg = res.ok ? '' : (res.data?.error || 'could not revoke the machine');
    load();
  }
  async function copy(what, text) {
    if (await copyText(text)) { copied = what; setTimeout(() => { if (copied === what) copied = ''; }, 1500); }
  }
</script>

<section class="mc">
  <header class="mc-head">
    <h1>Machines <span class="count">{nodes ? (nodes.length ? `${online}/${nodes.length} online` : '') : ''}</span></h1>
    {#if canManage && !adding}
      <button class="save" onclick={() => { adding = true; fresh = null; msg = ''; }}><Icon name="plus" size={14} /> Add a machine</button>
    {/if}
  </header>

  {#if canManage && adding}
    <div class="panel">
      <p class="hint">A one-time code lets a machine join this hub. Give it a name to recognise it (optional).</p>
      <form class="cmd-row" onsubmit={(e) => { e.preventDefault(); createCode(); }}>
        <!-- svelte-ignore a11y_autofocus -->
        <input class="cmd-input" placeholder="Name, e.g. Work laptop" bind:value={label} maxlength="80" autofocus />
        <button class="save" type="submit">Create code</button>
        <button class="chip" type="button" onclick={() => { adding = false; label = ''; }}>Cancel</button>
      </form>
    </div>
  {/if}

  {#if fresh}
    <div class="panel fresh">
      {#if expired(fresh.expiresAt)}
        <p><strong>This code has expired.</strong> Create a new one.</p>
        <div class="cmd-row"><button class="chip" onclick={() => (fresh = null)}>Close</button></div>
      {:else}
        <p class="code-line">
          <span>Code{fresh.label ? ` for “${fresh.label}”` : ''}</span>
          <code class="code">{fresh.code}</code>
          <span class="muted">expires in {left(fresh.expiresAt)}</span>
          <button class="chip" onclick={() => copy('code', fresh.code)}><Icon name={copied === 'code' ? 'check' : 'copy'} size={13} /> Copy</button>
        </p>
        <p class="hint">On the machine to add (hooked checked out, <code>multiMachine</code> flag on), run:</p>
        <div class="cmd-box">
          <code>{joinCommand(fresh)}</code>
          <button class="chip" onclick={() => copy('cmd', joinCommand(fresh))}><Icon name={copied === 'cmd' ? 'check' : 'copy'} size={13} /> Copy</button>
        </div>
        <p class="hint">The code works once, for 15 minutes, and is shown only now. Restarting hooked cancels pending codes.</p>
        <div class="cmd-row"><button class="chip" onclick={() => (fresh = null)}>Done</button></div>
      {/if}
    </div>
  {/if}

  {#if canManage && codes.length}
    <h2 class="sub">Pending codes</h2>
    <ul>
      {#each codes as c (c.id)}
        <li class="item">
          <span class="main">
            <span class="name">{c.label || 'Unnamed machine'}</span>
            <span class="meta">expires in {left(c.expiresAt)}</span>
          </span>
          <button class="chip" onclick={() => cancelCode(c)}>Cancel</button>
        </li>
      {/each}
    </ul>
  {/if}

  {#if msg}<p class="status">{msg}</p>{/if}

  {#if error}
    <p class="empty">Could not load machines: {error}</p>
  {:else if !nodes}
    <p class="empty">Loading…</p>
  {:else if !nodes.length}
    <div class="intro">
      <div class="intro-ico"><Icon name="monitor" size={28} /></div>
      <p><strong>No machine yet.</strong> This hub shows the sessions of other hooked instances next to its own.</p>
      <ol>
        <li>On the other machine, check out hooked and turn on the <code>multiMachine</code> feature flag.</li>
        <li>Here, click <em>Add a machine</em>: you get a one-time code and the command to run there (<code>mise run hub-join …</code>).</li>
        <li>It shows up on this page once it connects; its sessions join the list, badged with its name.</li>
      </ol>
      {#if !canManage}<p class="hint">Adding machines needs the signed-in owner (or, with auth off, this machine's own browser).</p>{/if}
      <p class="hint">Remote sessions are read-only for now (V1); driving them needs the <code>multiMachineDrive</code> flag. Declaring machines by hand (<code>nodes.json</code> / <code>hub.json</code>) is still possible: see <a href={README} target="_blank" rel="noreferrer">the hub module README</a>.</p>
    </div>
  {:else}
    {#if canManage && codes.length}<h2 class="sub">Machines</h2>{/if}
    <ul>
      {#each nodes as n (n.id)}
        {@const st = n.status || 'offline'}
        <li class="item">
          <span class="dot st-{st}" title={st}></span>
          <span class="main">
            <span class="name">{n.label || n.id}</span>
            <span class="meta">
              {#if n.label && n.label !== n.id}<span class="id">{n.id}</span> · {/if}{MODES[n.mode] || n.mode || '—'}{#if n.version} · v{n.version}{/if}{#if n.owner === 'che'} · <a href="/workspaces">Che workspace</a>{/if}
              · {st === 'online' ? 'connected' : 'last seen ' + seen(n.lastSeen)}
            </span>
          </span>
          <span class="sessions" title="Sessions of this machine in the list">{counts[n.id] || 0} session{(counts[n.id] || 0) === 1 ? '' : 's'}</span>
          <span class="badge st-{st}">{st}</span>
          {#if canManage && n.mode === 'tunnel' && typeof n.crossNode === 'boolean'}
            <button class="chip xn" class:on={n.crossNode} onclick={() => toggleCrossNode(n)}
              title={n.crossNode ? "This machine's agents may reach the other machines. Click to withdraw." : "Let this machine's agents reach the other machines (agent tools across machines)"}
              aria-pressed={n.crossNode}>cross-node {n.crossNode ? 'on' : 'off'}</button>
          {/if}
          {#if canManage}
            <button class="rm" onclick={() => revoke(n)} title="Revoke" aria-label="Revoke machine {n.label || n.id}"><Icon name="trash" size={13} /></button>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  {#if canManage && journal}
    <details class="journal" bind:open={journalOpen}>
      <summary>Cross-machine calls <span class="muted">({journal.length}{journal.length >= 100 ? '+' : ''})</span></summary>
      <p class="hint">Calls made by agent tools from one machine to another through this hub: who, where, what, and the answer's status. Never the content (prompts, replies). Kept in memory, emptied by a restart.</p>
      {#if journal.length}
        <ul class="jl">
          {#each journal as j, i (i)}
            <li>
              <span class="muted">{seen(j.at)}</span>
              <span class="id">{j.caller}</span> → <span class="id">{j.machine}</span>
              <code>{j.method} {j.path}</code>
              <span class="badge" class:bad={j.status >= 400}>{j.status}</span>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="empty">No call yet.</p>
      {/if}
    </details>
  {/if}
</section>

<style>
  .mc { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: var(--space-18) var(--space-24) var(--space-80); max-width: 760px; }
  .mc-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-12); padding-bottom: var(--space-12); border-bottom: 1px solid var(--border); }
  h1 { margin: 0; font-size: var(--t-head); line-height: var(--lh-head); letter-spacing: -.01em; }
  .sub { margin: var(--space-16) 0 0; font-size: var(--t-ui); color: var(--muted); font-weight: 600; text-transform: uppercase; letter-spacing: .03em; }
  .count { color: var(--muted); font-size: var(--t-body); font-weight: 600; margin-left: var(--space-6); }
  .empty { color: var(--muted); padding: var(--space-16) 0; }
  .intro { color: var(--muted); padding: var(--space-18) 0; font-size: var(--t-body); line-height: 1.5; }
  .intro strong { color: var(--text); }
  .intro-ico { opacity: .5; margin-bottom: var(--space-6); }
  .intro ol { margin: var(--space-8) 0 var(--space-12); padding-left: var(--space-20); }
  .intro li { margin: var(--space-4) 0; }
  code { font-family: var(--mono); font-size: .92em; background: var(--bg3); padding: 0 var(--space-4); border-radius: var(--radius-4); }
  .intro a { color: var(--accent); }
  .hint { font-size: var(--t-meta); color: var(--muted); margin: var(--space-6) 0; }
  .muted { color: var(--muted); font-size: var(--t-meta); font-variant-numeric: tabular-nums; }
  .status { color: var(--muted); font-size: var(--t-ui); margin: var(--space-10) 0 0; }

  .panel { margin-top: var(--space-14); padding: var(--space-12) var(--space-14); border: 1px solid var(--border); border-radius: var(--radius-8); background: var(--bg2); font-size: var(--t-ui); }
  .panel.fresh { background: var(--accent-soft); border-color: var(--accent); }
  .panel p { margin: var(--space-6) 0; }
  .cmd-row { display: flex; align-items: center; gap: var(--space-10); flex-wrap: wrap; margin-top: var(--space-8); }
  .cmd-input { flex: 1; min-width: 200px; background: var(--surface); border: 1px solid var(--border2); border-radius: var(--radius-8); padding: var(--space-9) var(--space-12); color: var(--text); font-size: var(--t-ui); font-family: inherit; }
  .cmd-input:focus { outline: none; border-color: var(--accent); }
  .save { display: inline-flex; align-items: center; gap: var(--space-6); background: var(--accent); border: none; color: #fff; border-radius: var(--radius-8); padding: var(--space-9) var(--space-16); cursor: pointer; font-weight: 600; font-size: var(--t-ui); }
  .save:hover { background: var(--accent-d); }
  .chip { display: inline-flex; align-items: center; gap: var(--space-5); background: var(--bg3); border: 1px solid var(--border); color: var(--text); border-radius: var(--radius-20); padding: var(--space-5) var(--space-12); cursor: pointer; font-size: var(--t-ui); font-weight: 600; flex: none; }
  .chip:hover { border-color: var(--border2); }
  .code-line { display: flex; align-items: center; gap: var(--space-10); flex-wrap: wrap; }
  .code { font-size: 1.35em; font-weight: 700; letter-spacing: .08em; padding: var(--space-2) var(--space-8); background: var(--surface); user-select: all; }
  .cmd-box { display: flex; align-items: center; gap: var(--space-10); background: var(--surface); border: 1px solid var(--border2); border-radius: var(--radius-8); padding: var(--space-8) var(--space-10); }
  .cmd-box code { flex: 1; min-width: 0; background: none; padding: 0; word-break: break-all; user-select: all; }

  ul { list-style: none; margin: 0; padding: var(--space-6) 0; }
  .item { display: flex; align-items: center; gap: var(--space-10); padding: var(--space-10); border-radius: var(--radius-8); }
  .item:hover { background: var(--bg2); }
  .dot { flex: none; width: 8px; height: 8px; border-radius: var(--radius-round); background: var(--muted); }
  .dot.st-online { background: var(--success); }
  .dot.st-incompatible { background: var(--warn); }
  .main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: var(--space-2); }
  .name { font-weight: 600; font-size: var(--t-body); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .meta { color: var(--muted); font-size: var(--t-meta); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .id { font-family: var(--mono); }
  .meta a { color: var(--accent); text-decoration: none; }
  .sessions { flex: none; color: var(--muted); font-size: var(--t-meta); font-variant-numeric: tabular-nums; }
  .badge { flex: none; font-size: var(--t-micro); font-weight: 700; text-transform: uppercase; letter-spacing: .03em; padding: var(--space-2) var(--space-7); border-radius: var(--radius-6); background: var(--bg3); color: var(--muted); }
  .badge.st-online { color: var(--success); }
  .badge.st-incompatible { color: var(--warn); }
  .rm { flex: none; background: var(--surface); border: 1px solid var(--border); color: var(--muted); border-radius: var(--radius-6); width: 26px; height: 24px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
  .rm:hover { border-color: #f04438; color: #f04438; }
  .xn { font-size: var(--t-micro); padding: var(--space-3) var(--space-9); color: var(--muted); }
  .xn.on { color: var(--accent); border-color: var(--accent); }
  .journal { margin-top: var(--space-18); font-size: var(--t-ui); }
  .journal summary { cursor: pointer; color: var(--muted); font-weight: 600; }
  .jl li { display: flex; align-items: center; gap: var(--space-8); flex-wrap: wrap; padding: var(--space-4) 0; font-size: var(--t-meta); border-bottom: 1px solid var(--border); }
  .badge.bad { color: #f04438; }
</style>
