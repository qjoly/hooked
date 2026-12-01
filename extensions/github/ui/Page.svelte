<script>
  import { onMount, untrack } from 'svelte';
  import { ago, goto, jpost, Icon, GhDetail } from '@hooked/ext/ui';
  import { ghFilter } from '../lib/filter.js';
  import { markGithubNotificationsDone } from './api.js';

  // The session dock's PR actions (core routes, shared with the desktop app).
  const reviewPrInSession = (url) => jpost('/api/github/review', { url });
  const approvePr = (url) => jpost('/api/github/approve', { url });

  let res = $state(null); // { notifications, issues, mine, review, fetchedAt } | { error }
  let loading = $state(false);
  let query = $state('');
  let repo = $state(''); // '' = all repositories
  let open = $state(null); // URL shown in the detail panel
  let clearing = $state(false); // notifications being marked as done
  let clearError = $state('');
  let repoPrs = $state(null); // { repo, total, prs } | { repo, error } for the selected repo

  // Plain click opens the panel; a modified click keeps the browser's own behaviour.
  function peek(e, url) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || !/\/(pull|issues)\/\d+$/.test(url)) return;
    e.preventDefault();
    open = open === url ? null : url;
  }

  // The server answers at once with its last overview; a stale one is followed by a second
  // call that waits for the refresh it started, so the page paints first and updates after.
  async function load(refresh = false) {
    loading = true;
    clearError = '';
    try {
      const r = await (await fetch('/api/github' + (refresh ? '?refresh=1' : ''))).json();
      if (!r.error || !res || res.error) res = r;
      if (r.stale) return await load(true);
    } catch (e) {
      if (!res || res.error) res = { error: e.message };
    } finally {
      loading = false;
    }
    if (refresh && repo) loadRepo(repo, true);
  }
  onMount(() => load());

  async function loadRepo(name, refresh = false) {
    try {
      const r = await (await fetch(`/api/github/repo?repo=${encodeURIComponent(name)}${refresh ? '&refresh=1' : ''}`)).json();
      if (repo === name) repoPrs = { ...r, repo: name };
    } catch (e) {
      if (repo === name) repoPrs = { repo: name, error: e.message };
    }
  }
  // Every open PR of the selected repo, not only the viewer's own and review requests.
  $effect(() => {
    const name = repo;
    untrack(() => {
      if (!name) { repoPrs = null; return; }
      if (repoPrs?.repo !== name) repoPrs = { repo: name, loading: true };
      loadRepo(name);
    });
  });

  // Clears what the column shows, filters included: a filtered view clears only its matches.
  async function clearNotifications(items) {
    clearing = true;
    clearError = '';
    try {
      const { data } = await markGithubNotificationsDone(items.map((n) => n.id));
      const done = new Set(data.done || []);
      res.notifications = res.notifications.filter((n) => !done.has(n.id));
      clearError = data.error || '';
    } catch (e) {
      clearError = e.message;
    } finally {
      clearing = false;
    }
  }

  // Per-PR action state, keyed by URL: 'approving' | 'approved' | 'reviewing' | error message.
  let acts = $state({});
  async function act(pr, kind) {
    acts[pr.url] = kind === 'approve' ? 'approving' : 'reviewing';
    const res = await (kind === 'approve' ? approvePr : reviewPrInSession)(pr.url)
      .catch((e) => ({ ok: false, data: { error: e.message } }));
    if (!res.ok) { acts[pr.url] = res.data?.error || 'Failed'; return; }
    if (kind === 'approve') { acts[pr.url] = 'approved'; return; }
    delete acts[pr.url];
    if (res.data.link) goto(res.data.link);
  }

  const DECISION = {
    APPROVED: { label: 'Approved', cls: 'ok' },
    CHANGES_REQUESTED: { label: 'Changes requested', cls: 'ko' },
    REVIEW_REQUIRED: { label: 'Review required', cls: 'wait' },
  };
  const CHECKS = {
    SUCCESS: { icon: 'circle-check', cls: 'ok', title: 'Checks passed' },
    FAILURE: { icon: 'close', cls: 'ko', title: 'Checks failed' },
    ERROR: { icon: 'warning', cls: 'ko', title: 'Checks errored' },
    PENDING: { icon: 'busy', cls: 'wait', title: 'Checks running' },
    EXPECTED: { icon: 'clock', cls: 'wait', title: 'Checks expected' },
  };
  const REVIEW = { APPROVED: 'ok', CHANGES_REQUESTED: 'ko', COMMENTED: 'neutral', DISMISSED: 'muted', PENDING: 'muted' };
  const REVIEW_LABEL = { APPROVED: 'approved', CHANGES_REQUESTED: 'requested changes', COMMENTED: 'commented', DISMISSED: 'dismissed', PENDING: 'pending' };

  // Reviews others left on my PRs, flattened so they read as their own feed.
  const reviews = $derived(
    (res?.mine || [])
      .flatMap((pr) => pr.reviews.filter((rv) => rv.author !== pr.author)
        .map((rv) => ({ ...rv, repo: pr.repo, title: pr.title, number: pr.number, updatedAt: rv.at })))
      .sort((a, b) => b.at.localeCompare(a.at)),
  );
  const lists = $derived({
    notifications: res?.notifications || [], issues: res?.issues || [],
    mine: res?.mine || [], review: res?.review || [], reviews,
  });

  // Repo rail: every repo with something in any column, most recently active first.
  const repos = $derived.by(() => {
    const m = new Map();
    for (const list of Object.values(lists)) {
      for (const x of list) {
        const r = m.get(x.repo) || { repo: x.repo, n: 0, last: '' };
        r.n++;
        if (x.updatedAt > r.last) r.last = x.updatedAt;
        m.set(x.repo, r);
      }
    }
    return [...m.values()].sort((a, b) => b.last.localeCompare(a.last));
  });

  const filter = $derived(ghFilter(query));
  const keep = (x) => (!repo || x.repo === repo) && filter.keep(x);
  const shownRepos = $derived(repos.filter((r) => filter.inScope(r.repo)));
  const cols = $derived([
    ...(repo ? [{ key: 'repo', label: 'Open pull requests', icon: 'pr', tint: 'var(--accent)',
      items: (repoPrs?.repo === repo && repoPrs.prs || []).filter(filter.keep),
      loading: repoPrs?.repo === repo && repoPrs.loading, error: repoPrs?.repo === repo && repoPrs.error,
      total: repoPrs?.repo === repo ? repoPrs.total : 0 }] : []),
    { key: 'notifications', label: 'Notifications', icon: 'bell', tint: 'var(--warn)', items: lists.notifications.filter(keep) },
    { key: 'issues', label: 'Assigned issues', icon: 'issue', tint: 'var(--success)', items: lists.issues.filter(keep) },
    { key: 'mine', label: 'My pull requests', icon: 'pr', tint: 'var(--accent)', items: lists.mine.filter(keep) },
    { key: 'review', label: 'Review requested', icon: 'eye', tint: 'var(--info)', items: lists.review.filter(keep) },
    { key: 'reviews', label: 'Latest reviews', icon: 'comment', tint: 'var(--danger)', items: lists.reviews.filter(keep) },
  ]);

  const short = (r) => r.split('/')[1] || r;
  const labelStyle = (c) => `--lc:#${c}`;
</script>

{#snippet where(x)}
  {#if !repo}<span class="repo">{short(x.repo)}</span>{/if}<span class="num">#{x.number}</span>
{/snippet}

{#snippet prCard(pr, showAuthor)}
  {@const c = CHECKS[pr.checks]}
  {@const d = DECISION[pr.decision]}
  <div class="top">
    {#if c}<span class="st {c.cls}" title={c.title}><Icon name={c.icon} size={14} /></span>{:else}<span class="st muted" title="No checks"><Icon name="dot" size={14} /></span>{/if}
    {@render where(pr)}
    <span class="when">{ago(pr.updatedAt)}</span>
  </div>
  <a class="title" class:sel={open === pr.url} href={pr.url} target="_blank" rel="noreferrer" onclick={(e) => peek(e, pr.url)}>{pr.title}</a>
  <div class="meta">
    {#if pr.draft}<span class="tag muted">Draft</span>{/if}
    {#if d}<span class="tag {d.cls}">{d.label}</span>{/if}
    {#each pr.reviews as rv (rv.author)}
      <a class="rv {REVIEW[rv.state] || 'neutral'}" href={rv.url} target="_blank" rel="noreferrer" title="{rv.author} {REVIEW_LABEL[rv.state] || rv.state} · {ago(rv.at)}">{rv.author}</a>
    {/each}
    {#if pr.requested.length}<span class="dim" title="Review requested">→ {pr.requested.join(', ')}</span>{/if}
    {#if showAuthor}<span class="dim">by {pr.author}</span>{/if}
    <span class="dim"><span class="add">+{pr.additions}</span> <span class="del">−{pr.deletions}</span></span>
    {#if pr.comments}<span class="dim"><Icon name="comment" size={12} /> {pr.comments}</span>{/if}
  </div>
  {@const a = acts[pr.url]}
  <div class="acts">
    {#if pr.author !== res?.viewer}
      <button class="act ok" onclick={() => act(pr, 'approve')} disabled={a === 'approving' || a === 'approved'} title="Approve on GitHub">
        <Icon name={a === 'approving' ? 'busy' : 'circle-check'} size={12} tint={false} /> {a === 'approved' ? 'Approved' : 'Approve'}
      </button>
    {/if}
    <button class="act" onclick={() => act(pr, 'review')} disabled={a === 'reviewing'} title="Review in a new session; nothing is posted to GitHub">
      <Icon name={a === 'reviewing' ? 'busy' : 'eye'} size={12} tint={false} /> Review in session
    </button>
    {#if a && !['approving', 'approved', 'reviewing'].includes(a)}<span class="act-err" title={a}>{a}</span>{/if}
  </div>
{/snippet}

<div class="gh">
  <header class="bar">
    <h1>GitHub</h1>
    <input class="search" type="search" placeholder="Filter by title or repo, org/ to scope…" bind:value={query} />
    {#if res?.fetchedAt}<span class="fetched">{loading ? 'updating…' : `fetched ${ago(res.fetchedAt)}`}</span>{/if}
    <button class="refresh" onclick={() => load(true)} disabled={loading}>
      <Icon name="refresh" size={14} /> {loading ? 'Loading…' : 'Refresh'}
    </button>
  </header>

  {#if !res}
    <p class="empty">Loading… (a cold fetch takes ~10 s)</p>
  {:else if res.error}
    <p class="empty err">GitHub unavailable: {res.error}<br /><span class="dim">Check <code>gh auth status</code>.</span></p>
  {:else}
    <div class="body">
      <nav class="rail" aria-label="Repositories">
        <button class="rrow" class:on={!repo} onclick={() => (repo = '')}>
          <span class="rname">All repositories</span><span class="rn">{shownRepos.reduce((n, r) => n + r.n, 0)}</span>
        </button>
        {#each shownRepos as r (r.repo)}
          <button class="rrow" class:on={repo === r.repo} onclick={() => (repo = repo === r.repo ? '' : r.repo)} title={r.repo}>
            <span class="rname"><span class="owner">{r.repo.split('/')[0]}/</span>{short(r.repo)}</span><span class="rn">{r.n}</span>
          </button>
        {/each}
      </nav>

      <div class="cols">
        {#each cols as col (col.key)}
          <section class="col" style="--col-tint:{col.tint}">
            <h2>
              <Icon name={col.icon} size={14} /> {col.label}<span class="cn">{col.items.length}</span>
              {#if col.key === 'notifications' && col.items.length}
                <button class="clear" onclick={() => clearNotifications(col.items)} disabled={clearing}
                  title="Mark the {col.items.length} notifications shown as done on GitHub">
                  <Icon name={clearing ? 'busy' : 'check'} size={13} tint={false} /> {clearing ? 'Clearing…' : 'Clear'}
                </button>
              {/if}
              {#if repo}<a class="ext" href="https://github.com/{repo}" target="_blank" rel="noreferrer" title="Open {repo} on GitHub"><Icon name="external" size={13} /></a>{/if}
            </h2>
            {#if col.key === 'notifications' && clearError}<p class="clear-err">Could not clear every notification: {clearError}</p>{/if}
            {#if col.error}
              <p class="clear-err">{col.error}</p>
            {:else if col.loading}
              <p class="none">Loading…</p>
            {:else if !col.items.length}
              <p class="none">Nothing here.</p>
            {:else}
              <ul>
                {#each col.items as x (x.url + (x.id || x.author || ''))}
                  <li class="item">
                    {#if col.key === 'notifications'}
                      <div class="top">
                        <span class="st neutral"><Icon name={x.type === 'PullRequest' ? 'pr' : x.type === 'Issue' ? 'issue' : 'bell'} size={14} /></span>
                        {#if !repo}<span class="repo">{short(x.repo)}</span>{/if}
                        <span class="when">{ago(x.updatedAt)}</span>
                      </div>
                      <a class="title" class:sel={open === x.url} href={x.url} target="_blank" rel="noreferrer" onclick={(e) => peek(e, x.url)}>{x.title}</a>
                      <div class="meta"><span class="tag neutral">{x.reason.replaceAll('_', ' ')}</span></div>
                    {:else if col.key === 'issues'}
                      <div class="top">
                        <span class="st ok"><Icon name="issue" size={14} /></span>
                        {@render where(x)}
                        <span class="when">{ago(x.updatedAt)}</span>
                      </div>
                      <a class="title" class:sel={open === x.url} href={x.url} target="_blank" rel="noreferrer" onclick={(e) => peek(e, x.url)}>{x.title}</a>
                      <div class="meta">
                        {#each x.labels as l (l.name)}<span class="label" style={labelStyle(l.color)}>{l.name}</span>{/each}
                        <span class="dim">by {x.author}</span>
                        {#if x.comments}<span class="dim"><Icon name="comment" size={12} /> {x.comments}</span>{/if}
                      </div>
                    {:else if col.key === 'reviews'}
                      <div class="top">
                        <span class="rv {REVIEW[x.state] || 'neutral'}">{x.author}</span>
                        <span class="dim">{REVIEW_LABEL[x.state] || x.state}</span>
                        <span class="when">{ago(x.at)}</span>
                      </div>
                      <a class="title" class:sel={open === x.url} href={x.url} target="_blank" rel="noreferrer" onclick={(e) => peek(e, x.url)}>{x.title}</a>
                      <div class="meta">{#if !repo}<span class="repo">{short(x.repo)}</span>{/if}<span class="num">#{x.number}</span></div>
                    {:else}
                      {@render prCard(x, col.key === 'review' || col.key === 'repo')}
                    {/if}
                  </li>
                {/each}
              </ul>
            {/if}
            {#if col.total > col.items.length && !query}<p class="more"><a href="https://github.com/{repo}/pulls" target="_blank" rel="noreferrer">{col.total - col.items.length} more on GitHub</a></p>{/if}
          </section>
        {/each}
      </div>

      {#if open}
        <aside class="detail" aria-label="Pull request or issue details">
          <button class="dclose" onclick={() => (open = null)} title="Close"><Icon name="close" size={14} /></button>
          <GhDetail url={open} />
        </aside>
      {/if}
    </div>
  {/if}
</div>

<style>
  .gh { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; padding: var(--space-14) var(--space-16) 0; gap: var(--space-12); }
  .bar { flex: none; display: flex; align-items: center; gap: var(--space-12); flex-wrap: wrap; }
  h1 { font-size: var(--t-title); line-height: var(--lh-title); margin: 0; letter-spacing: -.01em; }
  .search { flex: 0 1 340px; padding: var(--space-7) var(--space-12); border: 1px solid var(--border); border-radius: var(--radius-10); background: var(--bg2); color: var(--text); font-size: var(--t-ui); }
  .search:focus { outline: none; border-color: var(--accent); }
  .fetched { margin-left: auto; color: var(--muted); font-size: var(--t-meta); }
  .refresh { flex: none; display: inline-flex; align-items: center; gap: var(--space-6); padding: var(--space-6) var(--space-12); border: 1px solid var(--border); border-radius: var(--radius-10); background: var(--bg2); color: var(--text); font-size: var(--t-ui); font-weight: 600; cursor: pointer; }
  .refresh:hover:not(:disabled) { border-color: var(--accent); }
  .refresh:disabled { opacity: .6; cursor: progress; }
  .empty { color: var(--muted); text-align: center; padding: var(--space-60) 0; line-height: 1.7; }
  .empty.err { color: var(--danger); }
  code { background: var(--bg3); padding: 1px var(--space-5); border-radius: var(--radius-5); font-size: var(--t-meta); }

  .body { flex: 1 1 auto; min-height: 0; display: flex; gap: var(--space-12); }

  .rail { flex: 0 0 220px; overflow-y: auto; display: flex; flex-direction: column; gap: var(--space-2); padding-bottom: var(--space-14); }
  .rrow { display: flex; align-items: center; gap: var(--space-8); padding: var(--space-6) var(--space-9); border: none; border-radius: var(--radius-8); background: none; color: var(--text); font-size: var(--t-ui); text-align: left; cursor: pointer; }
  .rrow:hover { background: rgba(var(--ink-rgb), .05); }
  .rrow.on { background: var(--accent); color: var(--accent-fg); }
  .rname { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .owner { opacity: .55; }
  .rn { flex: none; font-size: var(--t-micro); font-weight: 600; opacity: .7; font-variant-numeric: tabular-nums; }

  .cols { flex: 1 1 auto; min-width: 0; display: flex; gap: var(--space-12); overflow-x: auto; scroll-snap-type: x proximity; padding-bottom: var(--space-14); }
  .col { flex: 1 1 0; min-width: 270px; max-width: 480px; min-height: 0; display: flex; flex-direction: column; border: 1px solid var(--border); border-radius: var(--radius-12); background: var(--bg2); scroll-snap-align: start; }
  .col h2 { flex: none; display: flex; align-items: center; gap: var(--space-7); margin: 0; padding: var(--space-10) var(--space-12); font-size: var(--t-ui); font-weight: 700; border-bottom: 1px solid var(--border); }
  .col h2 :global(svg) { color: var(--col-tint); }
  .cn { font-size: var(--t-micro); font-weight: 600; color: var(--col-tint); background: color-mix(in srgb, var(--col-tint) 14%, transparent); border-radius: var(--radius-pill); padding: 1px var(--space-8); }
  .ext { margin-left: auto; color: var(--muted); display: inline-flex; }
  .ext:hover { color: var(--accent); }
  .clear { margin-left: auto; display: inline-flex; align-items: center; gap: var(--space-4); padding: var(--space-2) var(--space-8); border: 1px solid var(--border); border-radius: var(--radius-7); background: none; color: var(--muted); font-size: var(--t-micro); font-weight: 600; cursor: pointer; }
  .clear:hover:not(:disabled) { color: var(--success); border-color: var(--success); }
  .clear:disabled { opacity: .6; cursor: progress; }
  .clear + .ext { margin-left: 0; }
  .col h2 .clear :global(svg) { color: inherit; } /* not the column tint */
  .clear-err { flex: none; margin: 0; padding: var(--space-8) var(--space-12); color: var(--danger); font-size: var(--t-meta); border-bottom: 1px solid var(--border); }
  .more { flex: none; margin: 0; padding: var(--space-8) var(--space-12); border-top: 1px solid var(--border); font-size: var(--t-meta); text-align: center; }
  .more a { color: var(--muted); }
  .more a:hover { color: var(--accent); }
  .none { color: var(--muted); font-size: var(--t-ui); text-align: center; padding: var(--space-24) 0; margin: 0; }
  .col ul { flex: 1 1 auto; min-height: 0; overflow-y: auto; list-style: none; margin: 0; padding: 0; }

  .item { padding: var(--space-10) var(--space-12); }
  .item + .item { border-top: 1px solid var(--border); }
  .item:hover { background: rgba(var(--ink-rgb), .03); }
  .top { display: flex; align-items: center; gap: var(--space-6); font-size: var(--t-meta); min-width: 0; }
  .repo { font-weight: 600; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .num { color: var(--muted); font-variant-numeric: tabular-nums; }
  .when { margin-left: auto; flex: none; color: var(--muted); }
  .title { margin-top: var(--space-4); color: var(--text); text-decoration: none; font-size: var(--t-ui); font-weight: 600; line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .title:hover, .title.sel { color: var(--accent); }
  .detail { position: relative; flex: 0 0 min(620px, 45vw); min-height: 0; overflow-y: auto; border: 1px solid var(--border); border-radius: var(--radius-12); background: var(--bg2); margin-bottom: var(--space-14); }
  .dclose { position: absolute; top: 10px; right: 10px; z-index: 1; display: inline-flex; padding: var(--space-4); border: none; background: none; color: var(--muted); border-radius: var(--radius-6); cursor: pointer; }
  .dclose:hover { color: var(--text); background: var(--bg3); }
  .detail :global(.hd) { padding-right: var(--space-40); }
  .meta { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-5) var(--space-7); margin-top: var(--space-6); font-size: var(--t-meta); }
  .meta:empty { display: none; }
  .dim { color: var(--muted); display: inline-flex; align-items: center; gap: var(--space-3); }
  .add { color: var(--success); }
  .del { color: var(--danger); }

  .acts { display: flex; align-items: center; gap: var(--space-6); margin-top: var(--space-6); opacity: 0; transition: opacity .12s; }
  .item:hover .acts, .acts:focus-within, .acts:has(.act-err), .acts:has(:disabled) { opacity: 1; }
  .act { display: inline-flex; align-items: center; gap: var(--space-4); padding: var(--space-2) var(--space-8); border: 1px solid var(--border); border-radius: var(--radius-7); background: none; color: var(--muted); font-size: var(--t-micro); font-weight: 600; cursor: pointer; }
  .act:hover:not(:disabled) { color: var(--accent); border-color: var(--accent); }
  .act.ok:hover:not(:disabled) { color: var(--success); border-color: var(--success); }
  .act:disabled { opacity: .7; cursor: default; }
  .act-err { color: var(--danger); font-size: var(--t-micro); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .st { display: inline-flex; flex: none; }
  .tag, .rv, .label { font-size: var(--t-micro); font-weight: 700; padding: 1px var(--space-7); border-radius: var(--radius-6); text-decoration: none; white-space: nowrap; }
  .tag { text-transform: uppercase; letter-spacing: .03em; }
  .label { color: color-mix(in srgb, var(--lc) 70%, var(--text)); background: color-mix(in srgb, var(--lc) 18%, transparent); }
  .ok { color: var(--success); } .tag.ok, .rv.ok { background: var(--success-soft); }
  .ko { color: var(--danger); } .tag.ko, .rv.ko { background: var(--danger-soft); }
  .wait { color: var(--warn); } .tag.wait, .rv.wait { background: var(--warn-soft); }
  .neutral { color: var(--text); } .tag.neutral, .rv.neutral { background: var(--bg3); }
  .muted { color: var(--muted); } .tag.muted, .rv.muted { background: var(--bg3); }
  .rv.muted { text-decoration: line-through; }

  @media (max-width: 760px) {
    .body { flex-direction: column; }
    .rail { flex: none; flex-direction: row; overflow-x: auto; overflow-y: hidden; padding-bottom: 0; }
    .rrow { flex: none; }
    .detail { flex: none; max-height: 70vh; }
    .col { flex-basis: 85vw; }
  }
</style>
