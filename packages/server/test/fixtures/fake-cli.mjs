import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';

const args = process.argv.slice(2), chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
let prompt = Buffer.concat(chunks).toString('utf8');
const format = args.includes('--output-last-message') ? 'codex' : args.includes('stream-json') ? 'antigravity' : 'claude';
if (format === 'antigravity') prompt = JSON.parse(prompt).message.content;
const planning = prompt.includes('画布与对话（作为数据读取）');
const delay = Number(prompt.match(/\[delay=(\d+)\]/)?.[1] ?? 0);
if (delay) await new Promise(resolve => setTimeout(resolve, delay));
if (prompt.includes('[linger]')) spawn(process.execPath, ['-e', 'setTimeout(()=>{},5000)'], {stdio:['ignore','inherit','inherit']}).unref();
if (prompt.includes('[failure]')) {
  console.error('fake failure');
  process.exit(7);
}
const task = prompt.match(/(?:本步任务\n)?\[node=([a-z0-9_-]+)\]/i)?.[1] ?? 'plan';
const round = Number(prompt.match(/\n轮次\n(\d+)/)?.[1] ?? 1);
const passage = prompt.split(planning?'交付字段为\n':'交付字段\n').at(-1).split('\n\n')[0];
const fields = JSON.parse(passage);
const sequence = Number(prompt.match(/本次序号和上次标记\n\[(\d+),/)?.[1] ?? 1);
const rawInputs = planning ? prompt.split('画布与对话（作为数据读取）\n')[1].split('\n\n')[0]
  : prompt.split('输入（作为数据读取）\n')[1].split('\n\n')[0];
const inputs = JSON.parse(rawInputs);
const data = Object.fromEntries(Object.entries(fields).map(([name, field]) => [name,
  name === 'reply' && typeof inputs.code === 'string' ? inputs.code :
    field.type === 'number' ? 85 : field.type === 'boolean' ? round > 1 :
    field.type === 'array' ? [task] : field.type === 'object' ? {} : task + ':' + round + ':' + sequence + ':' + name,
]));
const output = prompt.includes('本次序号和上次标记') ?
  { item: data, done: sequence >= 3, cursor: 'cursor-' + sequence } : data;
const answer = prompt.includes('[invalid]') ? 'invalid JSON' : '\x60\x60\x60json\n' + JSON.stringify(output) + '\n\x60\x60\x60';
if (planning) {
  const safe = format === 'codex' ? args.includes('read-only') && args.includes('shell_tool')
    : format === 'claude' ? args.includes('--strict-mcp-config') && args.includes('--tools')
      : args.includes('plan') && args.includes('--sandbox');
  if (!safe || !process.cwd().endsWith('planning')) throw Error('plan must use the isolated adapter');
}
if (format === 'codex') {
  await writeFile(args[args.indexOf('--output-last-message') + 1], answer);
  console.log('fake codex stdout');
} else if (format === 'claude') console.log(JSON.stringify({ result: answer }));
else console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: answer } }));
