/*
 * Agrégations de haut niveau : liste des sessions enrichie de l'état live (buildSessions),
 * statistiques d'usage (buildStats) et détail complet d'une session (sessionDetail).
 */
import path from 'node:path';
import { statSafe, truncTitle } from './util.js';
import { scanSessions, blankSummary } from './transcript.js';
import { scanAllSessions } from './sessions.js';
import { engineForSession, engineOf, providerConfigs, providerCapabilities, BUILTIN_PROVIDERS, sessionResumeCommand } from './providers.js';
import { repoSlug, worktreeOf } from './git.js';
import { prApprovalForSession } from './prApprovals.js';
import { readEvents, lastEventBySession, lastActivityEventBySession, modeForSession, liveQuestionForSession, liveQuestionBySession, livePlanForSession, livePlanBySession, eventSessionMeta, rcSessionIdsFromEvents } from './events.js';
import { liveStateFor } from './live.js';
import { profileOfSession, resolveLaunchForSession, agentAlive, agentSession, agentMode, agentAutoApprove, agentBusy, agentActivity, agentFollowup, agentLastProse, agentPendingAsk, agentCacheInfo } from './agent.js';
import { loadProfiles, profileInfo, findProfile } from './profiles.js';
import { sessionStatus, sessionStatusRaw, accountRateLimits, freshestStatusId } from './status.js';
import { scopedLimit, accountLimit, currentUtilization, usageFreshness, accountOf } from './utilization.js';
import { buildFileChanges } from './changes.js';
import { todoSummary } from './todos.js';
import { jobStatus, jobLabel } from './background.js';
import { subagentStatus } from './subagents.js';
import { readSessionMeta, groupInfo } from './sessionMeta.js';
import { DIGEST_PROMPT_PREFIX } from './config.js';
import { withSharedRows } from './transcriptCache.js';


// Sessions « live-only » : présentes dans les évènements de hooks mais pas encore
// dans un transcript (Claude Code n'écrit le .jsonl qu'au premier message de
// l'assistant). On les synthétise pour qu'elles apparaissent dès le lancement.
// Garde-fou : seulement les sessions récentes, non terminées, sans transcript sur disque
// (sinon scanSessions les aurait déjà ; un transcript supprimé reste donc masqué).
const EVENT_SESSION_MAX_AGE_MIN = 30;
// Outils qui rendent la main à l'utilisateur : leur tour n'est écrit dans le transcript qu'une fois
// la réponse donnée (cf. pendingLeadIn dans sessionDetail).
const HANDOFF_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
// Ce que les hooks savent et que le transcript ne dit pas ENCORE. Le CLI n'écrit le transcript
// principal qu'une fois le tour rendu : tant qu'un subagent foreground travaille (un skill lancé en
// commande slash), le fichier ne contient que deux lignes de file d'attente. La session avait donc
// « (sans titre) », aucun projet et une conversation vide alors qu'elle tournait depuis dix minutes.
// Les évènements de hooks, eux, portent le cwd et le prompt dès la première seconde.
function fillFromEvents(s, meta) {
  if (!meta) return s;
  if (!s.project && meta.cwd) { s.project = meta.cwd; s.projectName = path.basename(meta.cwd); }
  if (!s.firstPrompt && meta.firstPrompt) s.firstPrompt = meta.firstPrompt;
  if (meta.firstPrompt && (!s.title || s.title === '(sans titre)')) s.title = truncTitle(meta.firstPrompt, 50);
  return s;
}

function eventOnlySessions(knownIds, now = Date.now()) {
  const out = [];
  for (const [id, m] of eventSessionMeta()) {
    if (knownIds.has(id) || m.ended) continue;
    if (m.transcript && statSafe(m.transcript)) continue; // transcript écrit → géré par scanSessions
    // transcript déplacé à la corbeille (<projet>/bin/, cf. trash.js) → session supprimée : ne pas
    // la ressusciter en « event-only » (sinon elle réapparaît vide dans le dashboard).
    if (m.transcript && statSafe(path.join(path.dirname(m.transcript), 'bin', path.basename(m.transcript)))) continue;
    if (!m.lastTs || (now - Date.parse(m.lastTs)) / 60000 > EVENT_SESSION_MAX_AGE_MIN) continue;
    const s = blankSummary(id, m.transcript || null);
    if (m.cwd) { s.project = m.cwd; s.projectName = path.basename(m.cwd); }
    s.startTs = m.firstTs;
    s.lastTs = m.lastTs;
    // titre : 50 premiers caractères du prompt utilisateur (capté par le hook), sinon placeholder.
    if (m.firstPrompt) { s.firstPrompt = m.firstPrompt; s.title = truncTitle(m.firstPrompt, 50); }
    else s.title = '(nouvelle session)';
    out.push(s);
  }
  return out;
}

// Affinage de l'état déduit des hooks par l'état RÉEL de la session pilotée (registre de
// server/agent.js). Les hooks ne signalent ni la réflexion ni le streaming (aucun évènement entre
// deux outils) → sans affinage, une session qui mouline longtemps tombe à tort en 'idle' et une
// session finie sans Stop capté resterait 'working' pour toujours.
//
// Avant la migration, ce signal se devinait à l'écran du TUI : ligne de spinner du footer présente ⇒
// occupé, sinon comparaison du corps de conversation entre deux captures pour distinguer « en train
// d'écrire » de « tour fini » — deux heuristiques fragiles, et la source de plusieurs bugs
// d'affichage clignotant. L'Agent SDK publie l'information directement (`session_state_changed`,
// `status`, `result`), donc on la prend telle quelle :
//   'running'          → la session travaille                              → 'working'
//   'requires_action'  → elle attend une action de toi (question/plan/permission) → 'attention'
//   'idle'             → tour terminé                                      → 'waiting'
// `alive` = la session tourne dans CE processus hooked. Morte (ou jamais pilotée par hooked : une
// session ouverte à la main dans un terminal), on ne peut rien affirmer de plus que les hooks : on
// se contente de rétrograder un 'working' périmé en 'waiting'. On ne touche jamais 'ended'.
//
// Une réserve sur 'idle' : le CLI se tait pendant qu'un subagent FOREGROUND travaille (un skill
// comme /code-review) — aucun `status`, aucun message assistant ne remonte au parent, donc le SDK
// reste sur le 'idle' de la fin du tour précédent. Les hooks du subagent, eux, continuent d'arriver.
// Rétrograder sur un 'idle' PLUS ANCIEN que le dernier hook affichait « Waiting for you » sur une
// session qui travaillait depuis dix minutes. Entre les deux sources, c'est la plus fraîche qui
// gagne — même règle que pour les jauges de contexte.
function refineWithAgent(state, alive, sdkState, { hookTs = null, sdkTs = null } = {}) {
  // 'ended' vient du hook SessionEnd du process PRÉCÉDENT. Une session reprise est vivante et
  // pilotable : garder 'ended' faisait afficher ENDED sur une session à laquelle on peut parler,
  // et inversement laissait croire qu'un envoi partirait alors qu'il n'y avait personne.
  if (state === 'ended' && !alive) return state;
  if (!alive) return state === 'working' ? 'waiting' : state;
  if (sdkState === 'requires_action') return 'attention';
  if (sdkState === 'running') return 'working';
  if (sdkState === 'idle' && state !== 'attention') {
    if (state === 'working' && hookIsFresher(hookTs, sdkTs)) return 'working';
    return 'waiting';
  }
  return state;
}

// Le hook est-il postérieur au dernier message du SDK ? Sans les deux horodatages on ne peut rien
// affirmer, et on garde le comportement d'avant (le SDK tranche).
function hookIsFresher(hookTs, sdkTs) {
  const h = typeof hookTs === 'number' ? hookTs : Date.parse(hookTs || '');
  const s = typeof sdkTs === 'number' ? sdkTs : Date.parse(sdkTs || '');
  return Number.isFinite(h) && Number.isFinite(s) && h > s;
}

// Re-badge une session « tour terminé » en 'background' quand elle a un job/veilleur de fond ENCORE
// actif et qu'elle est VIVANTE. On ne touche QUE 'waiting' (un Stop capté, autoritaire).
// Session morte ⇒ le process de fond est mort avec elle ⇒ reste 'waiting'.
//
// MAIS 'working' prime sur 'background' : un veilleur/wakeup de fond (Monitor / ScheduleWakeup /
// message en file) peut RÉ-INVOQUER la session après le Stop → elle se remet à mouliner, mais aucun
// hook UserPromptSubmit/PreToolUse n'a encore atterri, donc l'état capté est toujours 'waiting'.
// `busy` (registre) tranche : true ⇒ elle travaille pour de bon → 'working'. null (session non
// pilotée) ⇒ on ne promeut pas, on retombe sur 'background' (comportement historique).
function withBackgroundState(state, alive, activeCount, busy) {
  if (state === 'waiting' && alive && activeCount > 0) return busy === true ? 'working' : 'background';
  return state;
}

// max de deux horodatages ISO, null-safe (comparaison lexicographique : tout est en UTC « …Z »).
const maxTs = (a, b) => (a && b ? (a > b ? a : b) : (a || b || null));

function buildSessions() {
  const sessions = scanAllSessions();
  const known = new Set(sessions.map((s) => s.id));
  sessions.push(...eventOnlySessions(known));
  const last = lastEventBySession();
  const acts = lastActivityEventBySession(); // même lecture (cache mtime/size), une passe de plus
  const questions = liveQuestionBySession(); // une passe (vs liveQuestionForSession par session)
  const plans = livePlanBySession();         // idem pour les plans ExitPlanMode
  // Démons remote-control : masqués de la liste — c'est de l'infra, pas des sessions qu'on pilote.
  // Reconnus par le drapeau `rc` que hook.cjs recopie depuis HOOKED_RC (cf. extensions/remote-control).
  const hiddenRc = rcSessionIdsFromEvents();
  const visible = sessions.filter((s) => {
    if (hiddenRc.has(s.id)) return false;
    // Digest runs from before utility calls were traceless were recorded as sessions: hidden.
    if (typeof s.firstPrompt === 'string' && s.firstPrompt.startsWith(DIGEST_PROMPT_PREFIX)) return false;
    return true;
  });
  const now = Date.now();
  const evMeta = eventSessionMeta();
  const meta = readSessionMeta();
  const profiles = loadProfiles().profiles; // read once for the whole list, not once per session
  for (const s of visible) {
    fillFromEvents(s, evMeta.get(s.id));
    s.profile = profileInfo(profileOfSession(s.id), profiles);
    s.group = groupInfo(s.id, meta);
    // dépôt GitHub (owner/repo) pour le regroupement sidebar ; null hors dépôt git.
    s.repo = repoSlug(s.project);
    s.worktreeOf = worktreeOf(s.project);
    const ev = last.get(s.id);
    const live = liveStateFor(ev);
    if (live) {
      s.state = live.state;
      s.currentTool = live.tool;
      s.liveTs = ev.ts;
    } else {
      const ageMin = s.lastTs ? (now - Date.parse(s.lastTs)) / 60000 : Infinity;
      s.state = ageMin < 3 ? 'working' : 'past';
      s.currentTool = null;
      s.liveTs = null;
    }
    // Deux horloges. `lastActivity` = activité réelle (âge affiché, clé de tri) ; un kill de hooked
    // ne doit pas rajeunir une session de trois jours. Repli sur `liveTs` pour une session tout
    // juste lancée, qui n'a qu'un SessionStart et pas encore de transcript.
    const actEv = acts.get(s.id);
    s.lastActivity = maxTs(actEv ? actEv.ts : null, s.lastTs) || s.liveTs || null;
    // `lastSeenTs` = l'ancien calcul, cycle de vie compris. Seul isFinishedAndCold le lit.
    s.lastSeenTs = maxTs(s.liveTs, s.lastTs);
    // La session tourne-t-elle dans ce hooked ? (remplace « son pane tmux existe-t-il encore ? »)
    // Faux pour une session terminée ET pour une session ouverte à la main dans un terminal : elle
    // reste visible et à jour via les hooks, mais n'est pas pilotable depuis le dashboard.
    const agent = agentSession(s.id);
    s.live = !!agent;
    const busy = agent ? !!agent.busy : null;
    s.state = refineWithAgent(s.state, s.live, agent ? agent.sdkState : null,
      { hookTs: s.liveTs, sdkTs: agent ? agent.lastMsgAt : null });
    // jobs de fond de la session, chacun classé par jobStatus (croise notif terminale, timeout
    // Monitor, vivacité de la session). SEUL 'running' compte comme actif → forme légère sidebar.
    // Only an engine that has them (Claude: Monitor / run_in_background) reports any.
    const eng = engineForSession(s);
    const bgRunning = (eng.backgroundJobs ? eng.backgroundJobs(s).jobs : [])
      .filter((j) => jobStatus(j, s.live, now) === 'running');
    s.bgJobs = bgRunning.map((j) => ({ kind: j.kind, label: jobLabel(j), startedAt: j.startTs, status: 'running' }));
    // 'working' prime sur 'background' quand la session a un job de fond ET mouline vraiment.
    s.state = withBackgroundState(s.state, s.live, bgRunning.length, busy);
    // outil en cours, publié par le flux SDK (remplace le gérondif animé du spinner du TUI).
    // Le verbe d'activité vient du flux SDK ; il se tait pendant qu'un subagent foreground
    // travaille, alors que les hooks, eux, nomment l'outil en cours. Sans ce repli la session
    // n'affiche qu'un « Working… » nu pendant toute une revue.
    s.activity = s.state === 'working' ? ((agent && agent.activity) || s.currentTool || null) : null;
    // suggestion de prompt suivant (message `prompt_suggestion` du SDK — c'était le ghost text DIM
    // de la boîte de saisie). Exposée dans la liste pour la proposer en quick action au Deck.
    s.followup = (agent && s.state !== 'working') ? agent.followup : null;
    // prompt-cache clock: the sidebar counts down how long the cache stays warm (cf. sessionCache)
    s.cache = sessionCache(s, agent ? agentCacheInfo(s.id) : null, s.profile);
    // effort : vrai effort de la statusline (toutes sessions) en priorité, sinon résolution
    // persistée du lancement (survit à la fin de la session). modèle explicite idem.
    const li = resolveLaunchForSession(s.id);
    const raw = sessionStatusRaw(s.id);
    s.effort = (raw && raw.effort && raw.effort.level) || (li ? li.effort : null);
    if (li && li.model && !s.model) s.model = li.model;
    // Attente en cours : le registre est autoritaire quand la session est pilotée (il couvre AUSSI
    // les demandes de permission d'outil, nouvelles au dashboard) ; sinon on retombe sur les
    // évènements de hooks, seule source pour une session ouverte hors hooked.
    const ask = s.live ? agentPendingAsk(s.id) : null;
    s.liveQuestion = (ask && ask.kind !== 'plan' && ask.kind !== 'pr')
      ? { id: ask.id, kind: ask.kind, questions: ask.questions }
      : (questions.get(s.id) || null);
    s.livePlan = (ask && ask.kind === 'plan')
      ? { id: ask.id, plan: ask.plan }
      : (plans.get(s.id) || null);
    // Pull request waiting for approval (server/prApprovals.js): the session's ask, or one that
    // could not take the ask slot because another ask held it.
    s.livePr = s.live ? ((ask && ask.kind === 'pr' && ask.pr) || prApprovalForSession(s.id)) : null;
    // résumé compact de la TodoList (où en est la session) — léger, pour la sidebar.
    s.todo = todoSummary(eng.todos ? eng.todos(s) : null);
  }
// tri : plus récente activité d'abord
  visible.sort((a, b) => String(b.lastActivity || '').localeCompare(String(a.lastActivity || '')));
  // on n'expose pas byDay en entier dans la liste (lourd) — juste un flag + la question
  // (légère) pour permettre la réponse en 1 clic directement depuis la sidebar.
  return visible.map(({ byDay, file, pendingQuestion, liveQuestion, livePlan, livePr,
                         firstPrompt, prLinks, issueLinks, tools, lastPrompt, lastReply, ...rest }) => {
    const question = liveQuestion || pendingQuestion || null;
    // Payload léger pour la LISTE (inbox / board / overview). On retire les champs que seul le
    // DÉTAIL consomme — firstPrompt (Trash a son propre endpoint), prLinks/issueLinks (onglets du
    // cockpit, via sessionDetail), tools (byTool est calculé côté stats sur scanSessions), et le
    // plan complet (juste un flag ici) — et on tronque lastPrompt (affiché en snippet 1 ligne +
    // recherche par préfixe). sessionDetail garde tout, texte intégral. Cf. réduction ~300KB→~180KB.
    return {
      ...rest,
      title: meta[rest.id]?.name || rest.title,
      lastPrompt: typeof lastPrompt === 'string' ? lastPrompt.slice(0, 160) : lastPrompt,
      lastReply: typeof lastReply === 'string' ? lastReply.slice(0, 240) : lastReply,
      hasQuestion: !!question, question, hasPlan: !!livePlan,
      hasPr: !!livePr, pr: livePr || null,
    };
  });
}

// Enveloppes ASYNCHRONES conservées pour les endpoints chauds (/api/sessions, poll ~5 s) et pour le
// détail. Elles ne réchauffent plus rien : l'état live vient d'un registre EN MÉMOIRE (server/agent.js)
// au lieu de `tmux capture-pane`. Avant, chaque session vivante déclenchait une capture SYNCHRONE
// (~74 ms) dans la boucle, ce qui gelait l'event loop par paquets de 500 ms–1 s à 80 sessions et
// obligeait à un pré-chauffage concurrent. Il ne reste rien à pré-charger — on garde les noms pour ne
// changer aucune signature d'appelant.
async function buildSessionsWarm() { return buildSessions(); }
async function sessionDetailWarm(id) { return sessionDetail(id); }

function buildStats(rangeDays) {
  const sessions = scanAllSessions();
  const cutoff = rangeDays ? Date.now() - rangeDays * 86400000 : 0;
  const totals = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, cost: 0, turns: 0, sessions: 0, prompts: 0 };
  const byDay = {};
  const byModel = {};
  const byProject = {};
  const byTool = {};
  for (const s of sessions) {
    const inRange = !cutoff || (s.lastTs && Date.parse(s.lastTs) >= cutoff);
    if (!inRange) continue;
    totals.sessions++;
    totals.prompts += s.userPrompts;
    for (const [day, d] of Object.entries(s.byDay)) {
      if (cutoff && Date.parse(day) < cutoff - 86400000) continue;
      const t = (byDay[day] = byDay[day] || { cost: 0, output: 0, input: 0, cacheRead: 0, turns: 0 });
      t.cost += d.cost; t.output += d.output; t.input += d.input; t.cacheRead += d.cacheRead; t.turns += d.turns;
      totals.input += d.input; totals.output += d.output; totals.cacheCreate += d.cacheCreate;
      totals.cacheRead += d.cacheRead; totals.cost += d.cost; totals.turns += d.turns;
    }
    if (s.model) {
      const m = (byModel[s.model] = byModel[s.model] || { cost: 0, turns: 0 });
      m.cost += s.cost; m.turns += s.assistantTurns;
    }
    const pn = s.projectName || 'unknown';
    const pr = (byProject[pn] = byProject[pn] || { cost: 0, sessions: 0, output: 0 });
    pr.cost += s.cost; pr.sessions++; pr.output += s.usage.output;
    for (const [tool, n] of Object.entries(s.tools)) byTool[tool] = (byTool[tool] || 0) + n;
  }
  return { totals, byDay, byModel, byProject, byTool };
}

// Équivalent de `/usage` pour l'onglet Stats : rate limits du compte (5 h / 7 j, globaux),
// contexte/effort/modèle de la session la plus fraîche (statusline) + rate limits du compte.
// Réutilise server/status.js ; dégrade en null si aucun snapshot.
// The Fable weekly bucket is model-scoped: absent from the statusline payload, so it comes from
// the account usage endpoint / Claude Code's usage cache (cf. server/utilization.js) and is merged
// into `account`, along with `usage` (which source answered, how old) for the staleness hint.
// The 5h / 7d buckets come from whichever source answered most recently: the freshest status
// snapshot (statusline tap for a TUI session, server/agent-status.js for an SDK-driven one) or the
// account usage payload. Freshness decides — an old snapshot must never outrank a live poll.
// `profileId`: whose account the gauges are of; none = the default account. A profile with no account
// of its own (a compatible server, a token in the env) has no gauges to show: `account` is null.
function buildUsage(profileId = null) {
  const profile = profileId && profileId !== 'default' ? findProfile(profileId) : null;
  const id = freshestStatusId();
  const session = id ? sessionStatus(id) : null;   // contexte/effort/modèle/fastMode + rateLimit
  // A profile with no account of its own has no limits to show, but the provider views of the top bar
  // (pi usage…) still come with the response: they are not that profile's.
  if (profile && !profile.configDir) {
    const others = scanAllSessions();
    return { sessionId: id, session, account: null, profile: profile.id, pi: buildPiUsage(others), providers: buildProviderUsage(others) };
  }
  const acct = accountOf(profile);
  const rl = accountRateLimits(undefined, undefined, undefined, profile && profile.id); // le + frais de CE compte
  const now = Date.now();
  const util = currentUtilization(now, acct);
  const fable = scopedLimit('Fable', util);
  const fresh = usageFreshness(now, acct);
  const fromUsage = {
    fiveHour: accountLimit('session', util),
    sevenDay: accountLimit('weekly_all', util),
    at: fresh.at,
  };
  // The FRESHEST of the two wins, not the snapshot by default: a statusline file written three
  // days ago (last TUI opened) used to outrank a 60s-old poll, so the gauges looked frozen — all
  // the more since driven sessions stopped rendering a statusline at all.
  const usableUsage = fromUsage.fiveHour || fromUsage.sevenDay ? fromUsage : null;
  const rlAt = rl && rl.at ? Date.parse(rl.at) : 0;
  const usageAt = usableUsage && usableUsage.at ? Date.parse(usableUsage.at) : 0;
  const merged = (rl && (!usableUsage || rlAt >= usageAt)) ? rl : usableUsage;
  const account = (merged || fable)
    ? { fiveHour: null, sevenDay: null, at: null, ...merged, fable, usage: fresh }
    : null;
  const all = scanAllSessions();
  return {
    sessionId: id, session, account, profile: profile ? profile.id : null,
    // Historical key (web TopBar, desktop): every pi-engine provider together.
    pi: buildPiUsage(all),
    // One entry per non-Claude provider that has sessions: cost / tokens of the day + freshest
    // session, for providers without account rate limits.
    providers: buildProviderUsage(all),
  };
}

// Usage summary per provider, for those without account rate limits (whose header shows gauges).
function buildProviderUsage(sessions, meta = readSessionMeta()) {
  const out = {};
  for (const p of providerConfigs()) {
    if (providerCapabilities(p).rateLimits) continue;
    const u = usageSummary((sessions || []).filter((s) => s && s.provider === p.id), meta);
    if (u) out[p.id] = { ...u, label: p.label };
  }
  return out;
}

// Usage pi pour l'entête (TopBar), vue « pi » : sans rate limits de compte comme ceux
// d'Anthropic, donc l'entête affiche l'usage agrégé des sessions pi — coût et tokens du jour
// (byDay de chaque session), coût total, nombre de sessions — plus la session la plus fraîche
// (pilotée de préférence, son journal est live) pour le modèle et le contexte en tooltip.
// Pureté : la liste des sessions et la meta sont passées en paramètre (testable sans env).
// Legacy `pi` key: every session on the built-in pi provider's engine.
function buildPiUsage(sessions, meta = readSessionMeta()) {
  const engine = BUILTIN_PROVIDERS.pi.engine;
  return usageSummary((sessions || []).filter((s) => s && (s.engine || engineOf(s.provider)?.id) === engine), meta);
}

function usageSummary(sessions, meta) {
  const pi = (sessions || [])
    .filter((s) => s && !(meta[s.id] && meta[s.id].archived))
    .sort((a, b) => String(b.lastTs || '').localeCompare(String(a.lastTs || '')));
  if (!pi.length) return null;
  const today = new Date().toISOString().slice(0, 10);
  let todayCost = 0;
  let todayTokens = 0;
  let cost = 0;
  for (const s of pi) {
    const d = s.byDay && s.byDay[today];
    if (d) {
      todayCost += d.cost || 0;
      todayTokens += (d.input || 0) + (d.output || 0) + (d.cacheRead || 0) + (d.cacheCreate || 0);
    }
    cost += s.cost || 0;
  }
  const live = pi.find((s) => agentSession(s.id)) || null;
  const s = live || pi[0];
  const eng = engineForSession(s);
  const ctx = eng.context ? eng.context(s) : null;
  return {
    sessionId: s.id,
    title: s.title || null,
    model: s.model || null,
    live: !!live,
    at: s.lastTs || null,
    context: ctx ? { pct: Math.round(ctx.pct * 10) / 10, size: ctx.size, contextWindow: ctx.contextWindow } : null,
    sessions: pi.length,
    cost,
    todayCost,
    todayTokens,
  };
}

// Résout le chemin du fichier .output d'un job de fond À PARTIR de (session, taskId) — côté serveur.
// Le client ne fournit JAMAIS un chemin brut (anti path-traversal) : on relit les jobs détectés de
// la session et on ne renvoie que le outputPath qu'on a nous-mêmes extrait du transcript. null sinon.
function resolveBackgroundOutput(sessionId, taskId) {
  if (!sessionId || !taskId) return null;
  const s = scanAllSessions().find((x) => x.id === sessionId);
  if (!s || !s.file) return null;
  const eng = engineForSession(s);
  const jobs = typeof eng.backgroundJobs === 'function' ? eng.backgroundJobs(s) : null;
  const job = jobs && (jobs.jobs || []).find((j) => j.taskId === taskId);
  return job && job.outputPath ? job.outputPath : null;
}

// Prompt-cache clock of a session (cf. src/lib/promptCache.js), for the UI to derive warm/cold and
// the size of a cold resume. The registry knows a driven session's last request; the transcript's
// last response stands in otherwise — ended session, or resumed with no request yet in this process.
function sessionCache(s, live, profile = null) {
  // A compatible server has no Anthropic prompt cache. Without this the clock would count down the
  // default one hour for a session that has none, and the sidebar would show a warm cache.
  if (profile && profile.kind === 'compatible') return null;
  const t = s.lastUsage || null;
  const fromTranscript = t ? { lastRequestAt: t.ts, ttl: t.ttl, contextTokens: t.contextTokens } : null;
  if (!live) return fromTranscript;
  return {
    lastRequestAt: live.lastRequestAt ? new Date(live.lastRequestAt).toISOString() : (fromTranscript && fromTranscript.lastRequestAt) || null,
    ttl: live.ttl || (fromTranscript && fromTranscript.ttl) || null,
    contextTokens: live.contextTokens || (fromTranscript && fromTranscript.contextTokens) || null,
  };
}

function sessionDetail(id) {
  return withSharedRows(() => buildSessionDetail(id));
}

function buildSessionDetail(id) {
  const sessions = scanAllSessions();
  let s = sessions.find((x) => x.id === id);
  // session tout juste lancée : pas encore de transcript → on la sert depuis les hooks.
  if (!s) s = eventOnlySessions(new Set(sessions.map((x) => x.id))).find((x) => x.id === id);
  if (!s) return null;
  fillFromEvents(s, eventSessionMeta().get(id));
  s.worktreeOf = worktreeOf(s.project);
  const ev = readEvents().filter((e) => e.session_id === id).slice(-60);
  const last = ev.length ? liveStateFor(ev[ev.length - 1]) : null;
  // Read through the session's engine (Claude transcript, pi session file, provider journal…).
  const eng = engineForSession(s);
  const call = (fn, fallback) => (typeof eng[fn] === 'function' ? eng[fn](s) : fallback);
  let messages = s.file ? call('conversation', []) : [];
  // Le transcript ne porte pas encore le prompt (subagent foreground en cours, cf. fillFromEvents) :
  // les hooks, eux, l'ont capté. Sans ça la conversation reste « Empty conversation » pendant tout
  // le travail de la session.
  if (!messages.length && s.firstPrompt) {
    messages = [{ role: 'user', ts: s.startTs || null, text: s.firstPrompt, tools: [], fromHooks: true }];
  }
  // sessions sœurs créées / référencées par cette conversation (cartes vivantes du sous-onglet).
  const subSessions = s.file ? call('subSessions', []) : [];
  const changes = buildFileChanges(s);
  // Tours (prompts) de la conversation, pour filtrer les changements par prompt dans la lentille
  // Ship. On exclut les tours auto (wakeups SDK) ; l'attribution op→tour se fait par timestamp.
  const changeTurns = messages
    .filter((m) => m.role === 'user' && !m.auto && m.ts)
    .map((m, i) => ({ turn: i, ts: m.ts, prompt: (m.text || '').replace(/\s+/g, ' ').trim().slice(0, 100) }));
  const subagents = s.file ? call('subagents', []) : [];
  // screenshots vus/produits par la session et ses sous-agents (cf. server/screenshots.js).
  const screenshots = s.file ? call('screenshots', []) : [];
  // runs de workflow (outil `Workflow`) : phases + agents, live pendant le run puis figés depuis
  // l'enregistrement final. Cf. server/workflows.js pour les deux sources de vérité.
  const workflows = s.file ? call('workflows', []) : [];
  const todos = s.file ? call('todos', null) : null;
  const li = resolveLaunchForSession(id);
  const profile = profileInfo(profileOfSession(id), loadProfiles().profiles);   // null on the default profile
  const agent = agentSession(id);
  const alive = !!agent;
  // Attente en cours. Le registre de l'Agent SDK est autoritaire quand la session est pilotée : la
  // promesse `canUseTool` EST l'attente, il n'y a pas de décalage possible. Il couvre en plus les
  // demandes de PERMISSION d'outil, qu'on ne pouvait auparavant traiter que dans le TUI (donc via
  // tmux) : elles arrivent ici sous la même forme qu'une question, options « Allow once / Allow
  // always / Deny ». Sinon (session non pilotée) on retombe sur les hooks puis le transcript.
  const ask = alive ? agentPendingAsk(id) : null;
  const pendingQuestion = (ask && ask.kind !== 'plan' && ask.kind !== 'pr')
    ? { id: ask.id, kind: ask.kind, toolName: ask.toolName, questions: ask.questions }
    : (liveQuestionForSession(id) || s.pendingQuestion || null);
  const pendingPlan = (ask && ask.kind === 'plan')
    ? { id: ask.id, plan: ask.plan }
    : livePlanForSession(id);
  const pendingPr = alive ? ((ask && ask.kind === 'pr' && ask.pr) || prApprovalForSession(id)) : null;
  // statut réel issu de la statusline (effort, rate limits du compte, contexte). Prioritaire.
  const status = sessionStatus(id);
  // Texte d'introduction de la question / du plan en attente.
  // Tant qu'une AskUserQuestion (ou un ExitPlanMode) n'a pas reçu sa réponse, Claude Code n'écrit
  // RIEN du tour dans le transcript : thinking + texte + tool_use y tombent d'un seul coup à la
  // seconde où l'on répond. La prose qui précède la question — celle dont on a besoin POUR répondre
  // — n'existe donc sur disque qu'APRÈS coup, et aucun refetch ne la fera apparaître avant.
  // On la prend donc dans le dernier bloc de texte assistant vu passer sur le flux SDK (qui, lui,
  // le livre en temps réel) tant que le tour n'est pas retombé dans le .jsonl — là où l'ancien code
  // devait la re-scraper dans l'écran du TUI avec son scrollback.
  // Le témoin du flush : un chip de hand-off SANS RÉSULTAT dans la dernière bulle (l'appel
  // est écrit, sa réponse pas encore). Tester la seule présence du chip ne marche pas — la bulle
  // précédente porte le chip de la question DÉJÀ répondue (avec son résultat), ce qui coupait le
  // lead-in à chaque question posée après une première (mesuré de bout en bout sur l'API).
  const flushedHandoff = (() => {
    const m = messages[messages.length - 1];
    if (!m || m.role !== 'assistant') return false;
    return (m.parts || []).some((p) => p.type === 'tool' && HANDOFF_TOOLS.has(p.tool && p.tool.name) && !p.tool.result);
  })();
  const pendingLeadIn = ((pendingQuestion || pendingPlan) && alive && !flushedHandoff)
    ? agentLastProse(id) : null;
  const busy = agent ? !!agent.busy : null;
  const lastEv = ev.length ? ev[ev.length - 1] : null;
  const refined = refineWithAgent(last ? last.state : (s.state || 'past'), alive, agent ? agent.sdkState : null,
    { hookTs: lastEv ? lastEv.ts : null, sdkTs: agent ? agent.lastMsgAt : null });
  // jobs de fond de la session : TOUS (actifs + historique) avec leur statut, pour l'onglet Background.
  const bg = s.file ? call('backgroundJobs', { jobs: [] }) : { jobs: [] };
  const now = Date.now();
  const bgJobs = bg.jobs
    .map((j) => ({ ...j, label: jobLabel(j), status: jobStatus(j, alive, now) }))
    // running d'abord, puis les plus récents (doneAt sinon startTs) en tête ; borné à ~30 (payload).
    .sort((a, b) => {
      const ar = a.status === 'running' ? 1 : 0, br = b.status === 'running' ? 1 : 0;
      if (ar !== br) return br - ar;
      return String(b.doneAt || b.startTs || '').localeCompare(String(a.doneAt || a.startTs || ''));
    })
    .slice(0, 30);
  const runningCount = bgJobs.filter((j) => j.status === 'running').length;
  // Statut de chaque sous-agent : un agent pas encore fini tourne tant que la session vit (driven,
  // ou un tour en cours vu par les hooks pour une session ouverte à la main).
  const agentsAlive = alive || refined === 'working' || runningCount > 0;
  const subagentsOut = subagents.map((a) => (a.status ? a : { ...a, status: subagentStatus(a, agentsAlive) }));
  const state = withBackgroundState(refined, alive, runningCount, busy);
  const meta = readSessionMeta()[id];
  return {
    ...s, title: meta?.name || s.title, pendingQuestion, pendingPlan, pendingPr, pendingLeadIn, changeTurns,
    state, currentTool: last ? last.tool : null,
    bgJobs,
    // outil en cours, publié par le flux SDK (remplace le gérondif animé du spinner du TUI).
    activity: state === 'working' ? ((agent && agent.activity) || (last && last.tool) || null) : null,
    // suggestion de prompt suivant (message `prompt_suggestion` du SDK) quand le tour est fini.
    followupSuggestion: (agent && state !== 'working') ? agent.followup : null,
    // the loop guard interrupted a turn (src/lib/loopGuard.js): { tool, count, at }, until a reply.
    stuck: (agent && agent.stuck) || null,
    // la session est-elle pilotable depuis le dashboard ? (elle tourne dans ce processus hooked)
    live: alive,
    group: groupInfo(id),
    sideQuests: meta?.sideQuests || {},
    // deep-link relatif vers cette session (à émettre par un agent en markdown : `[label](/session/<id>)`).
    link: '/session/' + encodeURIComponent(id),
    // shell line that resumes it by hand, from its engine (null: it only resumes through hooked).
    resumeCommand: sessionResumeCommand(s),
    // mode courant : lu dans le registre quand la session est pilotée (le SDK le publie sur
    // `system/init` et `system/status`, fiable et temps-réel), sinon dernier mode vu par les hooks.
    permissionMode: agentMode(id) || modeForSession(id),
    // auto-approbation des demandes de permission d'outil (interrupteur de session, cf.
    // server/agent.js → setAutoApprove).
    autoApprove: agentAutoApprove(id),

    effort: (status && status.effort) || (li ? li.effort : null),
    model: (li && li.model && !s.model) ? li.model : s.model,
    launchModel: li ? li.model : null,   // forme courte (opus/sonnet…) pour relancer en conservant la config
    profile,
    rateLimit: status ? status.rateLimit : null,   // vrais % 5 h / 7 j du compte (via statusline)
    // No statusline outside Claude: the engine computes the gauge from its own store.
    context: (status && status.context) ? status.context : call('context', null),
    cache: sessionCache(s, alive ? agentCacheInfo(id) : null, profile),   // prompt-cache clock (warm/cold, cold-resume size)
    fastMode: status ? status.fastMode : false,
    events: ev, messages, subSessions, changes, subagents: subagentsOut, workflows, screenshots,
    todos: todos ? todos.todos : [], todoTs: todos ? todos.ts : null,
  };
}

export { sessionCache, buildSessions, buildSessionsWarm, buildStats, buildUsage, buildPiUsage, buildProviderUsage, sessionDetail, sessionDetailWarm, eventOnlySessions, fillFromEvents, refineWithAgent, withBackgroundState, resolveBackgroundOutput };
