/* Agrégateur : point d'entrée unique de la logique métier (back). */
// Aucune collision de noms d'exports entre les modules (vérifié : chaque symbole exporté
// est unique au dossier server/). `export * from` suffit donc — pas de réexport explicite
// à arbitrer. Note : images.js définit un `err400` interne mais ne l'exporte pas ; seul
// agent.js exporte `err400`, donc pas d'ambiguïté.
export * from './config.js';
export * from './providers.js';
export * from './settings.js';
export * from './tags.js';
export * from './sessionMeta.js';
export * from './folders.js';
export * from './util.js';
export * from './git.js';
export * from './gitOps.js';
export * from './pricing.js';
export * from './transcript.js';
export * from './conversation.js';
export * from './subSessions.js';
export * from './fork.js';
export * from './changes.js';
export * from './vcsDiff.js';
export * from './vcsBlame.js';
export * from './fileEdit.js';
export * from './reviewThreads.js';
export * from './subagents.js';
export * from './workflows.js';
export * from './todos.js';
export * from './background.js';
export * from './fileStream.js';
export * from './files.js';
export * from './commands.js';
export * from './capabilities.js';
export * from './events.js';
export * from './live.js';
export * from './agent.js';
export * from './llmTools.js';
export * from './terminal.js';
export * from './mcp.js';
export * from './plugins.js';
export * from './extensions.js';
export * from './sessionSources.js';
export * from './trace.js';
export * from './account.js';
export * from './profiles.js';
export * from './profileModels.js';
export * from './accountDir.js';
export * from './profilesFile.js';
export * from './profileRemoval.js';
export * from './mcpServers.js';
export * from './images.js';
export * from './uploads.js';
export * from './userFiles.js';
export * from './userTheme.js';
export * from './screenshots.js';
export * from './shutdown.js';
export * from './status.js';
export * from './stats.js';
export * from './detailDelta.js';
export * from './claudeUpdate.js';
export * from './desktopUpdates.js';
export * from './updates.js';
export * from './editor.js';
export * from './dirs.js';
export * from './trash.js';
export * from './worktrees.js';
export * from './prApprovals.js';
export * from './pi.js';
export * from './piAgent.js';
export * from './piCommands.js';
export * from './piMcp.js';
export * from './piCli.js';
export * from './sessions.js';
export * as searchIndex from './searchIndex.js';
// Namespacé pour la même raison que searchIndex : `lookup`, `partition`, `readSlice` sont des
// noms trop génériques pour un `export *`, où une collision fait disparaître un symbole SANS
// erreur — le barrel deviendrait faux en silence.
export * as symbols from './symbols.js';
export * from './sessionSchedules.js';
// /api/pi-accounts (the apps' alias) still reads pi's logins directly.
export * from './piAccounts.js';
