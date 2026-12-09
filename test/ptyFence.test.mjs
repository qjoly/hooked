/*
 * The ```pty fence the server writes for `!!command` (formatInteractiveCommand). The apps parse it
 * back into a code block whose info-string carries the PTY's id, which the block needs to attach
 * to the terminal.
 */
import { describe, it, expect } from 'vitest';
import { formatInteractiveCommand } from '../server/agent.js';

const lines = (cmd, id, cwd) => formatInteractiveCommand(cmd, id, cwd).split('\n');

describe('pty fence', () => {
  it('names the terminal and its folder in the info-string', () => {
    expect(lines('claude mcp login mcp-gateway', 'term_ab12', '/Users/q/code')[0]).toBe('```pty id=term_ab12 cwd=/Users/q/code');
  });

  it('keeps the command readable, so an expired terminal still says what ran', () => {
    expect(lines('vim /tmp/x', 'term_1', '/tmp')[1]).toBe('$ vim /tmp/x');
  });

  it('does not embed the output: a TUI would flood the transcript', () => {
    expect(lines('htop', 'term_1', '/tmp')).toEqual(['```pty id=term_1 cwd=/tmp', '$ htop', '```']);
  });

  it('leaves cwd out when there is none', () => {
    expect(lines('ls', 'term_1', '')[0]).toBe('```pty id=term_1');
  });
});
