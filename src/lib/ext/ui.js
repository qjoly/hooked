// `@hooked/ext/ui`: what a compiled extension page can import from the dashboard
// (docs/extensions.md). The names are part of the contract (EXTENSION_API) and must match
// UI_EXPORTS in server/extensionPages.js; test/extensionPages.test.mjs keeps the two in step.
// `data` is the filtered view of the sessions (incognito applies), never the raw list.
import { ui } from '../state.svelte.js';

export { goto } from '$app/navigation';
export { page } from '$app/state';

export { jget, jpost } from '../api.js';
export { pickFolder } from '../folderPicker.js';
export { data, settings, updateSettings, sessionTitle } from '../state.svelte.js';
export { extensionSettings } from '../extensions.svelte.js';
export { providerListAll, providerEngine, effectiveProvider, providerInfo, can } from '../providers.js';
export { knownProjects } from '../projects.js';
export { fmtSpan, ago, tagColor, fmtCost, fmtTokens, fmtDuration, shortModel, lotColor, prLabel, issueLabel } from '../format.js';
export { flash } from '../flash.svelte.js';
export { copyText } from '../clipboard.js';
export { default as Icon } from '../components/Icon.svelte';
export { default as ModelEffort } from '../components/ModelEffort.svelte';
export { default as Markdown } from '../components/Markdown.svelte';
export { default as BarChart } from '../components/BarChart.svelte';
export { default as FloatingWindow } from '../components/FloatingWindow.svelte';
export { default as GhDetail } from '../components/GhDetail.svelte';
export { themeType } from '../theme.svelte.js';

// The dashboard's live tick: it moves on every live event. Read it in an effect to refetch when
// sessions change (a read inside $effect tracks it).
const liveTick = () => ui.tick;
export { liveTick };
