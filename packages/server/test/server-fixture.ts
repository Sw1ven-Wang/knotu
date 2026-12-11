import { git, head } from './git-fixture.js';
import { once } from 'node:events';
import { writeFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { AgentNode, Cli, Edge, Graph, Node } from '@knotu/core';
import { startServer } from '../src/server.js';
import { hasClaudeSandbox } from './platform-skips.js';

export let app: Awaited<ReturnType<typeof startServer>>;
export let directory: string;
export let fixtureRoot: string;
export let fixtureHome: string;
export let socket: WebSocket | undefined;
export let messages: Record<string, any>[];

beforeEach(async () => {
  if(process.env.NODE_ENV!=='test')throw Error('服务测试要求 NODE_ENV=test。');
  directory = await realpath(await mkdtemp(join(tmpdir(), 'knotu-test-')));
  fixtureRoot=await mkdtemp(join(tmpdir(),'knotu-fake-cli-'));
  vi.stubEnv('FAKE_CLI_SESSION_ROOT',fixtureRoot);
  if(process.platform==='linux'){
    fixtureHome=await mkdtemp(join(tmpdir(),'knotu-test-home-'));
    vi.stubEnv('HOME',fixtureHome);
    vi.stubEnv('CODEX_HOME',undefined);
    vi.stubEnv('CLAUDE_CONFIG_DIR',undefined);
  }
  const fake = fileURLToPath(new URL('./fixtures/fake-cli.mjs', import.meta.url));
  if(process.platform==='linux'){
    vi.stubEnv('PATH', directory+':'+process.env.PATH);
    for(const binary of ['bwrap','socat'])await writeFile(join(directory,binary),'#!/bin/sh\nexit 0\n',{mode:0o700});
  }
  vi.stubEnv('KNOTU_TEST_CLI_CODEX', fake);
  vi.stubEnv('KNOTU_TEST_CLI_CLAUDE', fake);
  vi.stubEnv('KNOTU_TEST_CLI_ANTIGRAVITY', fake);
  app = await startServer({ workspace: directory, database: join(directory, 'knotu.sqlite'), port: 0 });
  messages = [];
});
afterEach(async () => {
  socket?.terminate();socket=undefined;
  const worktreeRoot=app?.engine.worktrees.root;
  await app?.close();
  const remove={recursive:true,force:true,maxRetries:5,retryDelay:100} as const;
  if(worktreeRoot)await rm(worktreeRoot,remove);
  await rm(fixtureRoot,remove);
  if(fixtureHome)await rm(fixtureHome,remove);
  vi.unstubAllEnvs();
  await rm(directory,remove);
});

type TestServer=Awaited<ReturnType<typeof startServer>>;
type BrowserAuth={Cookie:string;'X-Knotu-Session':string};
const browserSessions=new WeakMap<TestServer,Promise<BrowserAuth>>();
export function exchangeBootstrap(server:TestServer,nonce=new URLSearchParams(new URL(server.bootstrapUrl).hash.slice(1)).get('bootstrap')){
  return fetch(server.url+'bootstrap',{method:'POST',headers:{Origin:new URL(server.url).origin,
    'X-Knotu-Request':'1','Content-Type':'application/json'},body:JSON.stringify({nonce})});
}
export function browserAuth(server=app){
  let auth=browserSessions.get(server);
  if(!auth){
    auth=exchangeBootstrap(server).then(async response=>{
      expect(response.status).toBe(200);
      const data=await response.json();
      return {Cookie:response.headers.get('set-cookie')!.split(';',1)[0],'X-Knotu-Session':data.sessionKey};
    });
    browserSessions.set(server,auth);
  }
  return auth;
}

export async function api(path: string, method = 'GET', data?: unknown, expected = 200) {
  const response = await fetch(app.url + 'api/' + path, {
    method, headers: { Origin: new URL(app.url).origin, ...await browserAuth(), 'X-Knotu-Request':'1',
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const result = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(expected);
  return result;
}
export async function connect() {
  const auth=await browserAuth();
  socket = new WebSocket(app.url.replace('http', 'ws') + 'api/events', ['knotu','session.'+auth['X-Knotu-Session']], {
    origin: new URL(app.url).origin, headers:{Cookie:auth.Cookie},
  });
  socket.on('message', packet => messages.push(JSON.parse(packet.toString())));
  await once(socket, 'open');
}
export function event(predicate: (event: Record<string, any>) => boolean, timeout=8000) {
  return vi.waitFor(() => {
    const item = messages.find(predicate);
    expect(item).toBeDefined();
    return item!;
  }, { timeout, interval: 20 });
}
export function rawStatus(headers: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const req = request(app.url + 'api/status', { headers }, response => { response.resume(); resolve(response.statusCode!); });
    req.on('error', reject);req.end();
  });
}

export const start: Node = { id: 'start', name: '开始', type: 'start' };
export const end: Node = { id: 'end', name: '交付', type: 'end' };
export const link = (from: string, to: string, options: Partial<Edge> = {}): Edge => ({ id: from + '-' + to, from, to, op: 'always', ...options });
export const agent = (id: string, cli: Cli, options: Partial<AgentNode> = {}): AgentNode =>
  ({ id, name: id, type: 'agent', cli, prompt: '[node=' + id + ']', fields: [{ name: 'result', type: 'string' }],
    ...(!hasClaudeSandbox&&cli==='claude'?{permission:'workspace-write-no-shell'} as const:{}), ...options });
export function graph(name: string, nodes: Node[], edges: Edge[]): Graph {
  return { name, goal: '完成目标', nodes, edges, material: '', limit: 40, dispatch: 'pipeline' };
}
export function linear(name: string, ...agents: AgentNode[]) {
  const nodes = [{...start}, ...agents, {...end}];
  return graph(name, nodes, nodes.slice(1).map((node, index) => link(nodes[index].id, node.id)));
}
export function tool(name:string, args:Record<string,unknown>) {
  return '[tool='+Buffer.from(JSON.stringify({name,...args})).toString('base64url')+']';
}
export const channel=(from:string,to:string,kinds:('delegate'|'message'|'ask')[]=['delegate'],maxCalls=3)=>
  ({id:from+'-'+to,from,to,kinds,maxCalls});
export async function launch(design:Graph) {
  const saved=await api('workflows','POST',{graph:design},201);
  return api('workflows/'+saved.id+'/runs','POST',undefined,201);
}
export async function runStatus(id:string,status:string,timeout=11000) {
  return vi.waitFor(async()=>{
    const run=await api('runs/'+id);
    expect(run.status,JSON.stringify(run.records)).toBe(status);
    return run;
  },{timeout,interval:40});
}

export async function initArtifactRepo(autocrlf=false) {
  git(directory,['init','-b','main']);
  if(autocrlf)git(directory,['config','core.autocrlf','true']);
  git(directory,['config','user.name','Test']);
  git(directory,['config','user.email','test@localhost']);
  await writeFile(join(directory,'.gitignore'),'knotu.sqlite*\n.fake-sessions/\nbwrap\nsocat\n');
  await writeFile(join(directory,'common.txt'),'base\n');
  git(directory,['add','.']);
  git(directory,['-c','user.name=Test','-c','user.email=test@localhost','commit','-m','base']);
  await mkdir(app.engine.worktrees.root,{recursive:true});

  return head(directory);
}

export function replaceApp(server:typeof app){app=server;}

export async function useProcessRunner(){
  const database=app.store.databasePaths()[0];
  await app.close();
  replaceApp(await startServer({workspace:directory,database,port:0,runnerProcess:true}));
}
