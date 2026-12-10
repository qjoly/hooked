/*
 * The Panels extension's agent tool, show_panel. Offered only while the `showPanels` feature flag is
 * on (extension.json `toolsWhen`), at its historical place, last of the former core list
 * (`after`): its description and that place are part of every session's prompt prefix.
 */
'use strict';

const PANEL_EXAMPLE = [
  'const ui = require("@rune/ui");',
  'const hooked = require("@hooked");',
  'let state = hooked.state;',
  'hooked.changed.Connect((s) => { state = s; });',
  'const picked = new Set();',
  'module.exports = {',
  '    render(view) {',
  '        const rows = state.items.map((item, i) => ui.row(',
  '            { key: `item-${i}`, px: 8, py: 6, gap: 8, radius: 6,',
  '              fill: picked.has(i) ? "hover" : undefined, hover: "hover",',
  '              onPress() { picked.has(i) ? picked.delete(i) : picked.add(i); } },',
  '            [',
  '                ui.text(item.done ? "✓" : "○", { color: item.done ? "success" : "text-faint" }),',
  '                ui.text(item.title, { size: 13, color: "text" }),',
  '            ]));',
  '        return ui.col({ w: "full", pad: 16, gap: 8 }, [',
  '            ui.text(state.goal, { size: 15, weight: "semibold", color: "text" }),',
  '            ui.col({ w: "full", gap: 2 }, rows),',
  '        ]);',
  '    },',
  '    actions() {',
  '        const list = [...picked].sort((a, b) => a - b).map((i) => state.items[i].title);',
  '        return [',
  '            { label: "Looks good", send: { action: "approve" } },',
  '            ...(list.length > 0 ? [{ label: "Redo picked", send: { action: "redo", items: list } }] : []),',
  '        ];',
  '    },',
  '};',
].join('\n');

module.exports = ({ httpRequest }) => ({ tools: [{
  after: ['show_query', 'show_audio', 'get_digest', 'get_stats', 'search_sessions'],
  name: 'show_panel',
  description:
    'Opens a small interactive panel in a floating window of the hooked desktop app (Rune), built by a sandboxed ' +
    'JavaScript (PsychoScript) script you write: a progress board, a checklist, a small chart, a few buttons. Use it for live status of ' +
    'long work or when the user should pick or confirm something visually.\n\n' +
    'The script is `init.js` (pass it as `source`, or several modules as `files`, required with ' +
    '`require("@self/name")`). It is a CommonJS module, `module.exports = { render(view) { ... } }`, whose render builds nodes with `const ui = require("@rune/ui")`: ' +
    '`ui.col/row/box(props, children)` (a string child is text, null/undefined/false children are skipped), `ui.text(str, props)`, ' +
    '`ui.spacer()`. Props: key, w/h (points or "full"), minW/maxW/minH/maxH, grow, shrink, pad, px, py, pt/pr/pb/pl, ' +
    'gap, align, justify, center, wrap, fill, hover, press, border, borderWidth, radius, clip, scrollY, opacity, onPress; ' +
    'for text: size, weight ("regular", "medium", "semibold", "bold"), color, mono, tabular, truncate, noWrap. ' +
    'An onPress handler changes local variables and the panel re-renders. `await task.wait(s)` / `task.delay(s, fn)` animate.\n\n' +
    'Colours follow the user\'s hooked theme: text, text-muted, text-faint, text-accent, bg, bg-deep, surface, accent, ' +
    'border, border-weak, border-strong, hover, press, control-off, success, warning, danger, info, and the tinted ' +
    'backgrounds success-bg, warning-bg, danger-bg, info-bg; ui.hex("#rrggbb") for anything else.\n\n' +
    'Buttons that answer you are drawn by hooked in its own footer, never by your script: export `actions()` returning ' +
    '`{ label, send }` entries (4 at most). hooked reads it again whenever your script ran, so labels and `send` follow ' +
    'the panel\'s state. Only a real click on one reaches you, as a message saying the user clicked that button in this ' +
    'panel and what it sent (at most one every 2 s). There is no other way for a script to send anything.\n\n' +
    '`const hooked = require("@hooked")` gives `hooked.state` (the `state` you passed) and ' +
    '`hooked.changed.Connect((state) => { ... })`, which fires when you call show_panel again with the same `id` ' +
    'and only a new `state`: update live status that way rather than resending the source.\n\n' +
    'hooked frames the window with its own header naming your session, so the panel cannot pass for hooked\'s own ' +
    'cards; do not draw permission or approval prompts that imitate them.\n\n' +
    'Sandbox: no files, network, os or require outside the script; each call into the script stops after 250 ms; heap ' +
    'limited to 16 MB. You do not see the panel. If the script fails to compile, render or run a handler, the user ' +
    'sees an error card and the result of your next show_panel call for this id says what failed.\n\n' +
    'Example (state = { goal: "...", items: [{ title: "...", done: true }, ...] }):\n```js\n' + PANEL_EXAMPLE + '\n```',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Panel id, [A-Za-z0-9_-] (default "panel"). Call again with the same id to update it.' },
      title: { type: 'string', description: 'Window title' },
      source: { type: 'string', description: 'init.js source. Omit on an update that only changes `state`.' },
      files: { type: 'object', additionalProperties: { type: 'string' }, description: 'Several modules: relative path → JavaScript source, with an init.js' },
      state: { description: 'JSON the script reads as hooked.state (32 KB max)' },
      close: { type: 'boolean', description: 'Close the panel with this id' },
    },
    additionalProperties: false,
  },
  run: async (a) => {
    const launchKey = process.env.HOOKED_LAUNCH_KEY || '';
    if (a.close) return httpRequest('POST', '/api/panels', { op: 'close', id: a.id || 'panel', launchKey });
    const r = await httpRequest('POST', '/api/panels', { op: 'show', input: a, launchKey });
    if (!r.ok) return r;
    const note = r.data.session ? '' : ' This session is not driven by hooked, so clicks on send buttons have nowhere to go.';
    const prev = r.data.previousError;
    const failed = prev ? `\n\nThe previous version (rev ${prev.rev}) failed in the app: ${prev.message}` : '';
    return { ok: true, data: `Panel "${r.data.id}" shown in the hooked desktop app (rev ${r.data.rev}). You do not see it.${note}${failed}` };
  },
}] });
