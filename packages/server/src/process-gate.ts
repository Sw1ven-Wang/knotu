import { spawn } from 'node:child_process';

// The parent must persist our identity before we start the CLI.
process.once('disconnect', () => process.exit(1));
process.once('message', message => {
  if (message !== 'start') process.exit(1);
  process.removeAllListeners('disconnect');
  const [command, ...args] = process.argv.slice(2);
  if (process.platform === 'linux') process.execve!(command, [command, ...args], process.env as Record<string, string>);
  else {
    const child = spawn(command, args, { stdio: 'inherit', shell: false, windowsHide: true });
    child.once('error', error => { process.send?.({ error: error.message }); });
    child.once('exit', code => {
      // Retain the tree root until the parent has had a chance to invoke taskkill.
      if (process.connected) process.send?.({ exit: code ?? 1 });
      else process.exit(code ?? 1);
    });
    process.once('disconnect', () => child.kill());
  }
});
