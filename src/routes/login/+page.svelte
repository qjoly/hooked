<script>
  // Sign-in page (settings → auth 'login', server/auth.js). Rendered without the app shell (see
  // +layout.svelte). A successful sign-in reloads into `next`, so the shell boots with the cookie.
  import { page } from '$app/state';

  const rawNext = page.url.searchParams.get('next') || '/';
  // Same-site paths only: `next` must never send the browser to another origin.
  const next = rawNext.startsWith('/') && !rawNext.startsWith('//') && !rawNext.startsWith('/\\') ? rawNext : '/';

  let password = $state('');
  let error = $state('');
  let busy = $state(false);

  async function submit(e) {
    e.preventDefault();
    if (!password || busy) return;
    busy = true;
    error = '';
    try {
      const r = await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.ok) { location.href = next; return; }
      error = d.error || 'HTTP ' + r.status;
    } catch (err) {
      error = err.message || String(err);
    }
    busy = false;
    password = '';
  }
</script>

<svelte:head><title>Sign in · hooked</title></svelte:head>

<div class="lg">
  <form class="lg-card" onsubmit={submit}>
    <h1>hooked</h1>
    <p class="lg-hint">This dashboard is protected. Enter its password to continue.</p>
    <!-- svelte-ignore a11y_autofocus -->
    <input class="lg-input" type="password" autocomplete="current-password" placeholder="Password" aria-label="Password"
           bind:value={password} autofocus disabled={busy} />
    <button class="lg-btn" type="submit" disabled={busy || !password}>{busy ? 'Signing in…' : 'Sign in'}</button>
    {#if error}<p class="lg-err" role="alert">{error}</p>{/if}
  </form>
</div>

<style>
  .lg { flex: 1 1 auto; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px 16px; background: var(--bg); }
  .lg-card {
    width: 100%; max-width: 340px; display: flex; flex-direction: column; gap: 12px;
    background: var(--bg2); border: 1px solid var(--border); border-radius: 14px; padding: 28px 24px;
    box-shadow: var(--shadow-sm); color: var(--text);
  }
  h1 { margin: 0; font-family: var(--font-display); font-size: var(--t-head); font-weight: 700; }
  .lg-hint { margin: 0; color: var(--muted); font-size: var(--t-meta); line-height: 1.5; }
  .lg-input {
    font: inherit; font-size: var(--t-ui); padding: 9px 11px; border-radius: 9px;
    border: 1px solid var(--border2); background: var(--bg); color: var(--text);
  }
  .lg-input:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
  .lg-btn {
    font: inherit; font-size: var(--t-ui); font-weight: 600; padding: 9px 12px; border-radius: 9px; cursor: pointer;
    border: 1px solid var(--accent); background: var(--accent); color: var(--accent-fg);
  }
  .lg-btn:disabled { opacity: .55; cursor: default; }
  .lg-err { margin: 0; color: var(--danger); font-size: var(--t-meta); }
</style>
