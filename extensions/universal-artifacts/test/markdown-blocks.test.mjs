/**
 * A Markdown artifact's page, rendered from the blocks the artifacts server read in its source.
 */

import { describe, it, expect } from 'vitest';
import { renderBlocks } from '../lib/markdown-blocks.js';
import { applyMarkdownTextEdits } from '../lib/markdown-edits.js';

// The server's blocks of `source`: each text is given as it is written there, in document order.
function blocksOf(source, blocks) {
  let at = 0;
  return blocks.map(([type, ...lines], id) => ({
    id, type,
    lines: lines.map(({ texts, ...item }) => ({
      ...item,
      parts: texts.map((text) => {
        const start = source.indexOf(text, at);
        at = start + text.length;
        return { text, start };
      }),
    })),
  }));
}
const line = (...texts) => ({ texts });
const item = (depth, text, extra) => ({ texts: [text], depth, ordered: false, ...extra });
const render = (blocks) => renderBlocks(blocksOf('', blocks));

describe('renderBlocks', () => {
  it('gives each block one element, with its id and type', () => {
    expect(render([['heading-2', line('Plan')], ['paragraph', line('a', '**b**'), line('c')], ['divider'], ['quote', line('q')], ['table', line('x | y')]]))
      .toBe('<h2 data-block="0" data-block-type="heading-2">Plan</h2>\n'
        + '<p data-block="1" data-block-type="paragraph">a <strong>b</strong><br>c</p>\n'
        + '<hr data-block="2" data-block-type="divider">\n'
        + '<blockquote data-block="3" data-block-type="quote">q</blockquote>\n'
        + '<p data-block="4" data-block-type="table">x | y</p>');
  });

  it('shows code as written, escaped', () => {
    expect(render([['code', line('if (a < **b**)'), line(''), line('  c')]]))
      .toBe('<pre data-block="0" data-block-type="code">\nif (a &lt; **b**)\n\n  c</pre>');
  });

  it('nests lists, and goes on with an item after a line break', () => {
    expect(render([['bullet-list', item(0, 'a'), item(1, 'b', { ordered: true }), { texts: ['b2'], depth: 1, continues: true }, item(1, 'c'), item(0, 'd')]]))
      .toBe('<ul data-block="0" data-block-type="bullet-list"><li>a<ol><li>b<br>b2</li></ol><ul><li>c</li></ul></li><li>d</li></ul>');
  });

  it('shows the checkboxes of a task list', () => {
    expect(render([['task-list', item(0, 'a', { checked: true }), item(0, 'b', { checked: false })]]))
      .toBe('<ul data-block="0" data-block-type="task-list"><li class="task"><input type="checkbox" disabled checked>a</li>'
        + '<li class="task"><input type="checkbox" disabled>b</li></ul>');
  });
});

describe('applyMarkdownTextEdits with the server’s blocks', () => {
  const edit = (source, blocks, ...edits) => applyMarkdownTextEdits(source, edits, blocksOf(source, blocks));

  it('finds a text wrapped in a quote, whose second line has a marker', () => {
    expect(edit('> one\n> two\n\nend', [['quote', line('one', 'two')], ['paragraph', line('end')]], { oldText: 'one two', newText: 'three' }))
      .toBe('> three\n\nend');
  });

  it('finds code over several lines, its destinations-like text included', () => {
    expect(edit('```\na\n  f](x)\n```', [['code', line('a'), line('  f](x)')]], { oldText: 'a\n  f](x)', newText: 'a\n  g](x)' }))
      .toBe('```\na\n  g](x)\n```');
  });

  it('never counts what marks a block', () => {
    const source = '- [x] x\n- [ ] 1\n\n1. 1';
    const blocks = [{ id: 0, type: 'task-list', lines: [{ parts: [{ text: 'x', start: 6 }] }, { parts: [{ text: '1', start: 14 }] }] },
      { id: 1, type: 'numbered-list', lines: [{ parts: [{ text: '1', start: 20 }] }] }];
    expect(applyMarkdownTextEdits(source, [{ oldText: 'x', newText: 'y' }, { oldText: '1', newText: '2', occurrence: 2 }], blocks))
      .toBe('- [x] y\n- [ ] 1\n\n1. 2');
  });

  it('applies each edit on the result of the previous ones', () => {
    expect(edit('# 🎉 a\n\nb [a](a)', [['heading-1', line('🎉 a')], ['paragraph', line('b [a](a)')]],
      { oldText: '🎉 a', newText: '🎉 longer' }, { oldText: 'a', newText: 'z' }, { oldText: 'b', newText: '' })).toBe('# 🎉 longer\n\n [z](a)');
  });
});
