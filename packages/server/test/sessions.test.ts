import { expect, test } from 'vitest';
import { terminalCommand } from '../src/sessions.js';

test('quotes the working directory and uses the CLI-specific resume command', () => {
  const id='abcdefgh-1234';
  expect(terminalCommand("/tmp/a'b",'claude',id,'linux')).toBe("cd '/tmp/a'\\''b' && claude --resume "+id);
  expect(terminalCommand('C:\\Work Folder','codex',id,'win32')).toBe('cd /d "C:\\Work Folder" && codex resume '+id);
  expect(terminalCommand('C:\\%PATH%','claude',id,'win32')).toBeNull();
  expect(terminalCommand('/tmp','codex','--unsafe id','linux')).toBeNull();
});
