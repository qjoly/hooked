<script>
  import { onMount, onDestroy } from 'svelte';
  import Icon from '#lib/components/Icon.svelte';
  import { reply, interrupt, launch, getFiles, getCommands, uploadImage, uploadFile } from '#lib/api.js';
  import { loadSessions, ui, settings, wakeSession, data, openModal } from '#lib/state.svelte.js';
  import { agentName, formatAttachments, fmtBytes } from '#lib/format.js';
  import { refreshSchedules } from '#lib/sessionSchedules.svelte.js';
  import { createSpeechToText } from '#lib/speech.svelte.js';
  import { prepareImage } from '#lib/imageResize.js';

  // `newSession` : pas d'id encore — l'envoi LANCE une session neuve dans `project` (cwd) avec
  // le `model`/`effort` choisis ; `onLaunched(cwd)` est notifié pour ouvrir la session créée.
  // `worktree`: new session only — false, or { base, branch } for a fresh git worktree.
  // `followup` : suggestion de prompt suivant (déjà filtrée par l'appelant — texte à montrer, ou
  // null). La carte vit ICI, dans le socle, et non dans la conversation : elle propose ce qu'on
  // pourrait envoyer, donc elle est solidaire de la saisie et ne défile pas avec le transcript.
  // Seul le masquage remonte (`onFollowupDismiss`), parce qu'il est persisté par session.
  // `node`: the machine of the session (multi-machine hub), or where a new session is launched;
  // null for this one. An attached file is uploaded to that machine's disk.
  let { id, project = null, lastPrompt = '', node = null,
        onSent = null, newSession = false, model = '', effort = '', mode = 'default', profile = '', provider = null, worktree = false, ephemeral = false, onLaunched = null, groupWith = null, folder = null,
        followup = null, onFollowupDismiss = null, above = null, toolbar = null, below = null } = $props();
  // `toolbar` (snippet): renders the composer as one card, text area on top and a bar of chips
  // under it that also carries the mic and the send button (the New session page). `below` is
  // rendered inside the card, under that bar (secondary fields of a chip). Without `toolbar`, the
  // composer keeps its compact layout (text area beside the buttons).

  // Reprendre la suggestion pour la retoucher : on la pose dans la saisie sans envoyer, et la carte
  // s'efface — le texte est désormais dans la zone de saisie, l'y laisser en double n'apporte rien.
  function editFollowup() {
    const t = followup;
    if (!t) return;
    onFollowupDismiss?.(t);
    fillText(t);
  }

  let ta;                       // ref textarea
  let text = $state('');
  let status = $state({ text: '', cls: '' });
  let busy = $state(false);

  // ----- voice dictation (Web Speech API) -----
  // Mic button: the live transcript is appended to the text already typed. The
  // controller only exists in the browser (created on mount); on an unsupported
  // engine or with the mic denied its state is 'disabled' → no button at all.
  let speech = $state(null);
  const speechState = $derived(speech ? speech.state : 'disabled');
  onDestroy(() => { speech?.destroy(); window.removeEventListener('paste', onPaste); for (const c of aborts.values()) c.abort(); });
  function toggleSpeech() { speech?.toggle(text); }

  // Raccourcis affichés en permanence sous la zone de saisie (paires [touche, effet]) :
  // ils dépendent du mode d'envoi (lancement / réponse).
  const hints = $derived(
    newSession
      ? [['Enter', 'launch'], ['⇧Enter', 'new line'], ['@', 'file'], ['/', 'command'], ['⌘V', 'attach']]
      : [['Enter', 'send'], ['⇧Enter', 'new line'], ['@', 'file'], ['/', 'command'], ['!', 'shell'], ['!!', 'interactive shell'], ['⌘V', 'attach'], ['Esc×2', 'interrupt']],
  );

  // ----- brouillon persistant -----
  // Le composer est recréé à chaque changement de session (route `{#key id}`), donc `text`
  // serait perdu en quittant/revenant. On le sauvegarde dans localStorage, indexé par session
  // (ou par projet pour une session neuve) : le texte survit à la navigation et au rechargement.
  const draftKey = () => 'hooked:draft:' + (newSession ? 'new:' + (project || '') : (id || ''));
  let restored = false;         // évite d'écraser le brouillon stocké avant de l'avoir relu
  onMount(() => {
    try {
      const saved = localStorage.getItem(draftKey());
      if (saved) { text = saved; queueMicrotask(autosize); }
    } catch (_) {}
    restored = true;
    if (settings.speechEnabled !== false) {
      speech = createSpeechToText({ lang: settings.speechLang, onText: (t) => { text = t; queueMicrotask(autosize); } });
    }
    // ⌘V colle une image où que soit le focus sur la page (même hors du textarea : champ de
    // recherche projet, etc.) — utile sur l'écran « New session » où le focus n'est pas forcément
    // dans la zone de saisie.
    window.addEventListener('paste', onPaste);
    if (newSession) queueMicrotask(() => ta?.focus());
  });
  $effect(() => {
    const t = text;             // dépendance réactive
    if (!restored) return;
    try {
      if (t) localStorage.setItem(draftKey(), t);
      else localStorage.removeItem(draftKey());
    } catch (_) {}
  });

  // ----- images collées -----
  // chaque image est uploadée au serveur (chemin disque) et jointe au message à l'envoi :
  // Claude Code lit l'image via son chemin absolu, comme un drag-drop dans le TUI.
  let images = $state([]);      // { path, url (dataURL pour la miniature), name }
  // Other files: { key, name, size, progress, path } (path null while uploading).
  let files = $state([]);
  let imgUploading = $state(0);
  const uploading = $derived(imgUploading + files.filter((f) => !f.path).length);
  const aborts = new Map();     // key → AbortController of an upload in flight
  let fileInput;

  // colle d'image : intercepte les éléments image du presse-papier, les uploade en parallèle.
  // Le handler vit sur window (cf. onMount) pour capter ⌘V même sans focus dans le textarea.
  const IMG_EXT = /\.(png|jpe?g|gif|webp)$/i;
  const isImage = (f) => f.type.startsWith('image/') || IMG_EXT.test(f.name || '');
  function pastedFiles(clipboardData) {
    const items = clipboardData && clipboardData.items;
    if (!items) return [];
    const files = [];
    for (const it of items) {
      if (it.kind !== 'file') continue;
      const f = it.getAsFile();
      if (f) files.push(f);
    }
    return files;
  }
  // Images go through the resize + upload-image path (thumbnail); anything else is uploaded raw.
  // Gecko pastes a Finder image as « application/x-moz-file », hence the extension check in isImage.
  function addFiles(list) {
    for (const f of list) (isImage(f) ? addImage(f) : addFile(f));
  }
  function onPaste(e) {
    const files = pastedFiles(e.clipboardData);
    if (!files.length) return;          // collage de texte : on laisse le champ focalisé faire
    e.preventDefault();
    addFiles(files);
  }

  // Large screenshots are downscaled / re-encoded in the browser first (see imageResize.js):
  // a raw Retina PNG would blow past the server's request body limit.
  function imageError(msg) {
    status = { text: '✗ image: ' + msg, cls: 'err' };
    setTimeout(() => { status = { text: '', cls: '' }; }, 5000);
  }
  async function addImage(file) {
    imgUploading++;
    try {
      const { dataUrl } = await prepareImage(file);
      const res = await uploadImage(dataUrl, node).catch((err) => ({ ok: false, data: { error: err.message } }));
      if (res.ok) {
        images = [...images, { path: res.data.path, url: dataUrl, name: res.data.name }];
        queueMicrotask(() => ta && ta.focus());
      } else {
        imageError(res.data.error || (res.status === 413 ? 'image too large for the server' : 'upload failed'));
      }
    } catch (err) {
      imageError(err.message || 'cannot read image');
    } finally {
      imgUploading--;
    }
  }
  function fileError(name, msg) {
    status = { text: '✗ ' + name + ': ' + msg, cls: 'err' };
    setTimeout(() => { status = { text: '', cls: '' }; }, 5000);
  }
  let fileSeq = 0;
  const MAX_FILE_BYTES = 50 * 1024 * 1024; // server/uploads.js UPLOAD_MAX_BYTES
  async function addFile(file) {
    // A dropped folder arrives as an empty, typeless File.
    if (!file.size) return fileError(file.name || 'file', 'empty file or folder');
    if (file.size > MAX_FILE_BYTES) return fileError(file.name, `too large (${fmtBytes(file.size)}, max ${fmtBytes(MAX_FILE_BYTES)})`);
    const key = ++fileSeq;
    const ctl = new AbortController();
    aborts.set(key, ctl);
    files = [...files, { key, name: file.name || 'file', size: file.size, progress: 0, path: null }];
    const patch = (p) => { files = files.map((f) => (f.key === key ? { ...f, ...p } : f)); };
    const res = await uploadFile(file, { node, signal: ctl.signal, onProgress: (progress) => patch({ progress }) });
    aborts.delete(key);
    if (res.ok) {
      patch({ path: res.data.path, size: res.data.size });
      queueMicrotask(() => ta && ta.focus());
      return;
    }
    files = files.filter((f) => f.key !== key);
    if (!res.data.aborted) fileError(file.name || 'file', res.data.error || (res.status === 413 ? 'file too large for the server' : 'upload failed'));
  }
  function removeFile(key) {
    aborts.get(key)?.abort();
    files = files.filter((f) => f.key !== key);
  }
  function onPick(e) {
    addFiles(Array.from(e.currentTarget.files || []));
    e.currentTarget.value = '';
  }
  // Drag and drop of files onto the composer.
  let dragOver = $state(false);
  const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
  function onDragOver(e) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragOver = true;
  }
  function onDrop(e) {
    dragOver = false;
    const files = Array.from(e.dataTransfer?.files || []);
    if (!files.length) return;
    e.preventDefault();
    addFiles(files);
  }
  function removeImage(i) { images = images.filter((_, j) => j !== i); }

  // ----- auto-complétion @fichier + /commande -----
  // Items normalisés : { insert, label, sub, badge } — un seul rendu pour les deux modes.
  //  @ fichier  → déclenché après un « @ » précédé d'un espace/début.
  //  / commande → déclenché uniquement quand « / » est en tout début du message (position commande).
  let acItems = $state([]);
  let acSel = $state(-1);
  let acStart = -1;
  let acReq = 0;
  const acOpen = $derived(acItems.length > 0);

  function autosize() {
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 160) + 'px';
  }
  function closeAc() { acItems = []; acSel = -1; acStart = -1; }
  const baseName = (f) => f.slice(f.lastIndexOf('/') + 1);

  async function queryAc() {
    const pos = ta.selectionStart;
    const before = ta.value.slice(0, pos);
    // « / » en tout début de message → auto-complétion des commandes
    const cmd = before.match(/^\/([a-z0-9:_-]*)$/i);
    if (cmd) return queryCommands(cmd[1], pos);
    // « @ » → auto-complétion des fichiers du projet
    const at = before.match(/(^|\s)@([^\s@]*)$/);
    if (at) return queryFiles(at[2], pos, pos - at[2].length - 1);
    closeAc();
  }
  async function queryFiles(q, pos, start) {
    acStart = start; // index du « @ »
    const myReq = ++acReq;
    try {
      const d = await getFiles(id, q, newSession ? project : null, newSession ? node : null);
      if (myReq !== acReq || ta.selectionStart !== pos) return; // réponse périmée
      acItems = (d.files || []).slice(0, 30).map((f) => ({ insert: '@' + f + ' ', label: baseName(f), sub: f, badge: '' }));
      acSel = acItems.length ? 0 : -1;
    } catch (_) { closeAc(); }
  }
  async function queryCommands(q, pos) {
    acStart = 0; // index du « / » (début de message)
    const myReq = ++acReq;
    try {
      const d = await getCommands(id, q, newSession ? project : null, provider, newSession ? node : null);
      if (myReq !== acReq || ta.selectionStart !== pos) return; // réponse périmée
      acItems = (d.commands || []).map((c) => ({
        insert: '/' + c.name + ' ', label: '/' + c.name, sub: c.description || '',
        badge: c.group === 'custom' ? (c.source || 'custom') : 'built-in',
      }));
      acSel = acItems.length ? 0 : -1;
    } catch (_) { closeAc(); }
  }
  function moveAc(d) { if (acItems.length) acSel = (acSel + d + acItems.length) % acItems.length; }
  function acceptAc() {
    let i = acSel < 0 ? 0 : acSel;
    const it = acItems[i];
    if (it == null || acStart < 0) return;
    const before = ta.value.slice(0, acStart);
    const after = ta.value.slice(ta.selectionStart);
    text = before + it.insert + after;
    const pos = (before + it.insert).length;
    closeAc();
    queueMicrotask(() => { if (ta) { ta.focus(); ta.selectionStart = ta.selectionEnd = pos; autosize(); } });
  }

  function onInput() { autosize(); queryAc(); speech?.dismissFailure(); }
  function onKeydown(e) {
    // macOS : les touches Début/Fin sont des commandes de scroll système → elles scrollent la
    // conversation (.pane-body) au lieu de déplacer le curseur, même textarea focalisée. On rétablit
    // le comportement d'un champ texte normal (début/fin de ligne, ou du texte entier avec Cmd/Ctrl,
    // extension avec Maj) et on annule le scroll.
    if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      const v = ta.value, dir = ta.selectionDirection;
      const active = dir === 'backward' ? ta.selectionStart : ta.selectionEnd;
      const anchor = dir === 'backward' ? ta.selectionEnd : ta.selectionStart;
      let target;
      if (e.metaKey || e.ctrlKey) target = e.key === 'Home' ? 0 : v.length;
      else if (e.key === 'Home') target = v.lastIndexOf('\n', active - 1) + 1;
      else { const nl = v.indexOf('\n', active); target = nl === -1 ? v.length : nl; }
      if (e.shiftKey) {
        ta.selectionStart = Math.min(anchor, target);
        ta.selectionEnd = Math.max(anchor, target);
        ta.selectionDirection = target < anchor ? 'backward' : 'forward';
      } else {
        ta.selectionStart = ta.selectionEnd = target;
      }
      return;
    }
    if (acOpen) {
      if (e.key === 'ArrowDown') { e.preventDefault(); moveAc(1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); moveAc(-1); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); acceptAc(); return; }
      if (e.key === 'Escape') { e.preventDefault(); closeAc(); return; }
    }
    if (e.key === 'Escape') { e.preventDefault(); interruptEdit(); return; }
    // toute autre frappe désarme l'interruption en attente (évite un 2e Échap involontaire)
    if (armed) { disarm(); status = { text: '', cls: '' }; }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  }

  // Confirmation anti-Échap accidentel : interrompre Claude est coûteux, donc le 1er Échap
  // « arme » l'interruption et affiche un message ; il faut un 2e Échap dans les 3 s pour
  // réellement interrompre. Tout autre frappe (ou le délai) désarme sans rien annuler.
  let armed = false;
  let armTimer = null;
  function disarm() { armed = false; clearTimeout(armTimer); }

  // Echap (comme dans le CLI claude-code) : interrompt Claude et recharge le dernier prompt
  // dans le composer pour le corriger. Exposé au parent (écoute aussi Echap hors textarea).
  export function focus() { ta?.focus(); }

  export function interruptEdit() {
    if (newSession) { closeAc(); return; }
    // 1er Échap : on arme et on demande confirmation pour éviter les annulations accidentelles.
    if (!armed) {
      armed = true;
      status = { text: '⎋ Press Esc again to interrupt', cls: 'warn' };
      clearTimeout(armTimer);
      armTimer = setTimeout(() => { armed = false; status = { text: '', cls: '' }; }, 3000);
      queueMicrotask(() => { if (ta) ta.focus(); });
      return;
    }
    // 2e Échap dans la fenêtre : interruption réelle.
    disarm();
    interrupt(id).then(() => { loadSessions(); ui.tick++; }).catch(() => {});
    // Un brouillon en cours de saisie est VIDÉ par l'Échap×2 (le $effect retire aussi le brouillon
    // stocké) → on repart d'un composer propre après interruption, au lieu de laisser le prompt en
    // place. Composer déjà vide : on recharge le dernier prompt envoyé pour l'éditer/renvoyer.
    if (text.trim()) {
      text = '';
      autosize();
      status = { text: '⎋ interrupted — draft cleared', cls: '' };
      setTimeout(() => { status = { text: '', cls: '' }; }, 2500);
      queueMicrotask(() => { if (ta) ta.focus(); });
    } else {
      reloadPrompt();
    }
  }

  function reloadPrompt() {
    if (lastPrompt && !text.trim()) {
      text = lastPrompt;
      status = { text: '⎋ interrupted — prompt reloaded, edit then resend', cls: '' };
      setTimeout(() => { status = { text: '', cls: '' }; }, 3500);
    } else {
      status = { text: '⎋ interrupted', cls: '' };
      setTimeout(() => { status = { text: '', cls: '' }; }, 2000);
    }
    queueMicrotask(() => { if (ta) { ta.focus(); autosize(); ta.selectionStart = ta.selectionEnd = ta.value.length; } });
  }

  // Envoi programmatique (revue de fichiers) : on remplit le composer avec le prompt généré
  // puis on réutilise `send()` tel quel — même chemin réponse/nouvelle session, même
  // file d'attente + scroll. La revue apparaît donc comme un message normal dans le chat.
  export function sendText(t) {
    const v = typeof t === 'string' ? t.trim() : '';
    if (!v || busy || uploading) return;
    text = v;
    autosize();
    send();
  }

  // Pré-remplissage sans envoi (prompt de follow-up qu'on veut retoucher avant d'envoyer) :
  // on pose le texte dans la zone de saisie, curseur en fin, et on rend la main au clavier.
  // Un brouillon en cours n'est jamais écrasé — la suggestion est ajoutée à la suite.
  export function fillText(t) {
    const v = typeof t === 'string' ? t.trim() : '';
    if (!v) return;
    const draft = text.trim();
    text = draft ? draft + '\n\n' + v : v;
    queueMicrotask(() => { if (ta) { ta.focus(); autosize(); ta.selectionStart = ta.selectionEnd = ta.value.length; } });
  }

  async function send() {
    const t = text.trim();
    if ((!t && !images.length && !files.length) || busy || uploading) return;
    // Image paths are prefixed bare (Claude Code reads them like a drag-drop); other files get a line each.
    const full = formatAttachments(t, images.map((im) => im.path), files.map((f) => f.path));
    // A profile that is not the default has to name a model: without one the CLI would fall back to
    // its own default, a Claude name another server does not know.
    if (newSession && profile && profile !== 'default' && !model) { status = { text: '✗ no model to launch on this profile', cls: 'err' }; return; }
    busy = true;
    status = { text: newSession ? 'launching…' : 'sending…', cls: '' };
    const res = newSession
      ? await launch({ cwd: project, prompt: full, profile: profile || undefined, model, effort, provider, worktree, ephemeral, permissionMode: mode, groupWith: groupWith || undefined, folder: folder || undefined, incognito: ui.incognito || undefined }, node).catch((e) => ({ ok: false, data: { error: e.message } }))
      : await reply(id, full).catch((e) => ({ ok: false, data: { error: e.message } }));
    if (res.ok) {
      if (!newSession) wakeSession(id);
      text = ''; images = []; files = []; autosize();
      // Mode bash (`!commande`, cf. server/agent.js → runDriverCommand) : rien n'est parti au
      // modèle, donc pas de bulle « en file d'attente » — le compte rendu de la commande arrive
      // directement dans le transcript au prochain refetch. On affiche juste le code de sortie.
      const lc = res.data.localCommand;
      if (lc) {
        status = { text: (lc.code === 0 ? '✓' : '✗') + ' ' + lc.command.slice(0, 40) + ' → exit ' + lc.code, cls: lc.code === 0 ? 'ok' : 'err' };
        setTimeout(() => { status = { text: '', cls: '' }; }, 4000);
        setTimeout(() => { loadSessions(); ui.tick++; }, 300);
        busy = false;
        queueMicrotask(() => ta && ta.focus());
        return;
      }
      // `/later …` (server/sessionSchedules.js): scheduled, nothing went to the model.
      if (res.data.task || res.data.tasks) {
        const tk = res.data.task;
        status = { text: tk ? `✓ scheduled ${tk.label}` : `${res.data.tasks.length} scheduled task(s)`, cls: 'ok' };
        setTimeout(() => { status = { text: '', cls: '' }; }, 4000);
        refreshSchedules();
        ui.tick++;
        busy = false;
        queueMicrotask(() => ta && ta.focus());
        return;
      }
      // file d'attente + scroll auto : on signale au parent le message tout juste envoyé.
      if (!newSession && onSent) onSent(full);
      if (newSession && onLaunched) onLaunched(res.data.cwd || project, res.data.sessionId || null);
      const short = (res.data.sessionId || '').slice(0, 8);
      status = { text: newSession ? ('✓ session launched' + (short ? ' (' + short + ')' : '') + (res.data.worktree ? ' · ' + res.data.worktree.branch : '')) : '✓ sent', cls: 'ok' };
      setTimeout(() => { status = { text: '', cls: '' }; }, 3000);
      setTimeout(() => { loadSessions(); ui.tick++; }, 600);
    } else {
      status = { text: '✗ ' + (res.data.error || 'failed'), cls: 'err' };
      if (res.data.authRequired) openModal('account');
    }
    busy = false;
    queueMicrotask(() => ta && ta.focus());
  }
</script>

<!-- `.composer-dock` : socle opaque collé en bas du conteneur scrollable. Il porte le fondu
     (::before) et le fond plein — la conversation se dissout donc AU-DESSUS de la zone de saisie
     au lieu de glisser derrière elle. Le cadre `.composer` n'est plus sticky lui-même. -->
<div class="composer-dock">
{@render above?.()}
{#if followup}
  <div class="followup">
    <div class="fu-head">
      <span class="fu-ico"><Icon name="lightbulb" size={14} /></span> Suggested follow-up prompt
      <button class="fu-x" title="Dismiss" aria-label="Dismiss" onclick={() => onFollowupDismiss?.(followup)}><Icon name="close" size={14} /></button>
    </div>
    <div class="fu-text">{followup}</div>
    <div class="fu-actions">
      <button class="fu-take" onclick={() => sendText(followup)}><Icon name="send" size={14} /> Send</button>
      <button class="fu-edit" title="Prefill the composer without sending"
              onclick={editFollowup}><Icon name="pencil" size={14} /> Edit before sending</button>
    </div>
  </div>
{/if}
{#snippet actions()}
  <input class="attach-input" type="file" multiple bind:this={fileInput} onchange={onPick} tabindex="-1" aria-hidden="true" />
  <button class="reply-attach" type="button" disabled={busy} title="Attach files (or paste / drop them)"
          aria-label="Attach files" onclick={() => fileInput?.click()}><Icon name="paperclip" size={16} tint={false} /></button>
  {#if speechState !== 'disabled' && speechState !== 'failed'}
    {@const listening = speechState === 'listening'}
    {@const downloading = speechState === 'downloading'}
    <button class="reply-mic" class:listening class:downloading type="button" disabled={busy}
            title={listening ? 'Stop dictation' : downloading ? 'Downloading speech model…' : speechState === 'need-download' ? 'Download speech model' : 'Dictate (speech to text)'}
            aria-label="Dictate" onclick={toggleSpeech}><Icon name={listening ? 'square-filled' : downloading ? 'working' : 'mic'} size={16} tint={false} /></button>
  {/if}
  {#if toolbar}
    <button class="reply-send" disabled={busy || uploading > 0} onclick={send} title="Launch (Enter)">{newSession ? 'Launch' : 'Send'} <kbd class="send-kbd">↵</kbd></button>
  {:else}
    <button class="reply-send" disabled={busy || uploading > 0} onclick={send}>{#if newSession}Launch <Icon name="external" size={14} />{:else}Send <Icon name="send" size={14} />{/if}</button>
  {/if}
{/snippet}
<div class="composer" class:has-bar={!!toolbar} class:drag-over={dragOver} role="group" ondragover={onDragOver} ondragleave={() => (dragOver = false)} ondrop={onDrop}>
  <textarea bind:this={ta} bind:value={text} id="reply-text" rows={toolbar ? 3 : 1} disabled={busy}
            placeholder={newSession ? 'Describe your task to start the session…' : `Reply to ${agentName(provider, data.providerList)}…`}
            oninput={onInput} onkeydown={onKeydown} onblur={() => setTimeout(closeAc, 150)}></textarea>
  {#if !toolbar}
    <div class="composer-actions">{@render actions()}</div>
  {/if}
  {#if images.length || files.length || imgUploading}
    <div class="img-tray">
      {#each images as im, i}
        <div class="img-chip" title={im.path}>
          <img src={im.url} alt={im.name} />
          <button class="img-rm" title="Remove" onclick={() => removeImage(i)}>×</button>
        </div>
      {/each}
      {#each files as f (f.key)}
        <div class="file-chip" class:pending={!f.path} style:--p="{Math.round(f.progress * 100)}%" title={f.path || f.name}>
          <Icon name="file" size={13} />
          <span class="fc-name">{f.name}</span>
          <span class="fc-size">{f.path ? fmtBytes(f.size) : Math.round(f.progress * 100) + '%'}</span>
          <button class="fc-rm" type="button" title={f.path ? 'Remove' : 'Cancel upload'} aria-label="Remove {f.name}" onclick={() => removeFile(f.key)}>×</button>
        </div>
      {/each}
      {#if imgUploading}<div class="img-up"><Icon name="paperclip" size={13} /> upload…</div>{/if}
    </div>
  {/if}
  {#if toolbar}
    <div class="composer-bar">
      {@render toolbar()}
      <span class="composer-bar-sp"></span>
      <div class="composer-actions">{@render actions()}</div>
    </div>
    {@render below?.()}
  {/if}
  <div class="at-pop" class:hidden={!acOpen}>
    {#each acItems as it, i}
      <div class="at-item" class:sel={i === acSel} onmousedown={(e) => { e.preventDefault(); acSel = i; acceptAc(); }}>
        <span class="at-name">{it.label}</span>
        {#if it.badge}<span class="at-badge">{it.badge}</span>{/if}
        <span class="at-path">{it.sub}</span>
      </div>
    {/each}
  </div>
</div>
  <!-- Aide-mémoire SOUS le cadre, toujours visible (avant, ces raccourcis vivaient dans le
       placeholder → ils disparaissaient dès la première frappe). Le message de statut prend
       sa place quand il y en a un : une seule ligne, donc pas de saut de hauteur. -->
  <div class="composer-foot" class:bare={!!toolbar && !status.text && speechState !== 'failed'}>
    {#if speechState === 'failed'}
      <span class="reply-status warn">speech recognition unavailable on this browser</span>
    {:else if status.text}
      <span class="reply-status {status.cls}">{status.text}</span>
    {:else if !toolbar}
      {#each hints as h, i (h[0] + i)}
        <span class="hint"><kbd>{h[0]}</kbd> {h[1]}</span>
      {/each}
    {/if}
  </div>
</div>
