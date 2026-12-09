#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { startServer } from './server.js';

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command !== 'start') throw Error('用法：weave start --workspace <目录> [--port 4777] [--max-cli 2]');
  const { values } = parseArgs({ args, options: {
    workspace: { type: 'string' }, port: { type: 'string', default: '4777' }, 'max-cli': { type: 'string', default: '2' },
  } });
  const port = Number(values.port), maxCli = Number(values['max-cli']);
  if (!values.workspace) throw Error('请通过 --workspace 指定项目目录。');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('端口必须是 1 到 65535。');
  const server = await startServer({ workspace: values.workspace, port, maxCli });
  console.log(server.url + '#token=' + server.token);
  let shuttingDown = false;
  const stop = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void server.close().catch(error => { console.error(error.message); process.exitCode = 1; });
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, stop);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
