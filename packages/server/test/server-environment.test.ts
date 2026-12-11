import { hasLinuxProbeShim, hasDebianApt, isolateCliLookup } from './platform-skips.js';
import { isLoopbackHost } from '../src/providers.js';
import { runInNewContext } from 'node:vm';
import { readFile, unlink } from 'node:fs/promises';
import { git, head } from './git-fixture.js';
import { writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { prepare } from '@knotu/core';
import { startServer } from '../src/server.js';
import { app, directory, api, browserAuth, event, end, agent, graph, linear, launch, runStatus, initArtifactRepo, replaceApp } from './server-fixture.js';

function checkMap(result:{checks:{id:string;status:string;summary:string;detail?:string}[]}){
  return Object.fromEntries(result.checks.map(check=>[check.id,check]));
}

test('free environment probes report known versions, sanitized login, missing sandbox and Git executable',async()=>{
  vi.stubEnv('PATH','/nonexistent-knotu-test');
  vi.stubEnv('FAKE_PROBE_VERSION','0.172.0');
  vi.stubEnv('FAKE_STATUS_SECRET','never-return-this-login-token');
  const initial=await api('environment');
  const checks=checkMap(initial);
  expect(checks['codex.version'].status).toBe('ok');
  expect(checks['claude.version'].status).toBe('warn');
  expect(checks['codex.login'].summary).toContain('ChatGPT');
  expect(checks['claude.login']).toMatchObject({status:'ok',summary:'已登录（Claude 账号 · Pro 订阅）。'});
  expect(checks['codex.permission.workspace-write-no-shell'].status).toBe('na');
  expect(checks['antigravity.provider'].status).toBe('na');
  expect(JSON.stringify(initial)).not.toContain('fixture-private');
  expect(checks['antigravity.login'].status).toBe('skip');
  expect(checks['claude.permission.workspace-write'].status).toBe('fail');
  expect(checks['claude.permission.workspace-write-no-shell'].status).toBe('ok');
  expect(checks['host.git'].status).toBe('warn');
  expect(JSON.stringify(initial)).not.toContain('never-return-this-login-token');
  vi.stubEnv('FAKE_PROBE_UNSIGNED','1');
  expect(checkMap(await api('environment'))['codex.login'].status).toBe('ok');
  const fresh=checkMap(await api('environment?refresh=1'));
  expect(fresh['codex.login'].status).toBe('fail');
  expect(fresh['claude.login'].status).toBe('fail');
},15000);

test('reports missing CLI and skips dependent checks',async()=>{
  isolateCliLookup(directory);
  vi.stubEnv('KNOTU_TEST_CLI_CODEX',undefined);
  await api('settings/clis','PUT',{cli:'codex',enabled:true});
  const checks=checkMap(await api('environment'));
  expect(checks['codex.install'].status).toBe('fail');
  expect(checks['codex.version'].status).toBe('skip');
  expect(checks['codex.login'].status).toBe('skip');
});

test('provider list probes distinguish authentication from reachability and discard bodies',async()=>{
  const secret='provider-key-never-output';
  let passedHeader=false;
  const mock=createServer((request,response)=>{
    if(request.url==='/slow/models')return;
    passedHeader ||= request.headers.authorization==='Bearer '+secret;
    const path=request.url?.split('/')[1];
    response.writeHead(path==='deny'?401:path==='unsupported'?404:200);
    response.end('echo '+secret);
  });
  await new Promise<void>(resolve=>mock.listen(0,'127.0.0.1',resolve));
  try{
    const port=(mock.address() as {port:number}).port;
    const profile=async(name:string)=>(await api('providers','POST',{name,kind:'openai',model:'fixture',
      baseUrl:'http://127.0.0.1:'+port+'/'+name,secret},201)).id as string;
    const [accepted,denied,unsupported,slow]=await Promise.all(['valid','deny','unsupported','slow'].map(profile));
    const value=await api('environment');
    const at=(id:string,check:string)=>checkMap(value)['provider.'+id+'.'+check];
    expect(passedHeader).toBe(true);
    expect(at(accepted,'auth').status).toBe('ok');
    expect(at(denied,'reach').status).toBe('ok');
    expect(at(denied,'auth').status).toBe('fail');
    expect(at(unsupported,'auth').status).toBe('skip');
    expect(at(slow,'reach')).toMatchObject({status:'warn',summary:'检测未完成，可重试。'});
    expect(JSON.stringify(value)).not.toContain(secret);
  }finally{
    mock.closeAllConnections();
    await new Promise<void>(resolve=>mock.close(()=>resolve()));
  }
},15000);

test('streams completed checks before an independent probe times out',async()=>{
  await app.close();
  vi.stubEnv('FAKE_PROBE_SLOW','1');
  replaceApp(await startServer({workspace:directory,database:join(directory,'knotu.sqlite'),port:0,environmentTimeout:800}));
  const res=await fetch(app.url+'api/environment?stream=1',{headers:{
    ...await browserAuth(),'X-Knotu-Request':'1',Origin:new URL(app.url).origin,
  }});
  const reader=res.body!.getReader(), decoder=new TextDecoder();
  let accumulated='';
  for(;;){const part=await reader.read();if(part.done)break;accumulated+=decoder.decode(part.value,{stream:true});}
  const events=accumulated.trim().split('\n').map(line=>JSON.parse(line));
  expect(events[0].type).toBe('begin');
  const host=events.findIndex(event=>event.check?.id==='host.node');
  const version=events.findIndex(event=>event.check?.id==='codex.version');
  expect(host).toBeGreaterThan(0);
  expect(version).toBeGreaterThan(host);
  expect(events[version].check).toMatchObject({status:'warn',summary:'检测未完成，可重试。'});
  expect(events.at(-1).type).toBe('deep');
},10000);

test('preflight identifies node failures, blocks checked launch, and allows warnings',async()=>{
  vi.stubEnv('FAKE_PROBE_UNSIGNED','1');
  const flow=await api('workflows','POST',{graph:linear('Preflight',agent('main','codex'))},201);
  let result=await api('workflows/'+flow.id+'/preflight','POST');
  expect(result.blocked).toBe(true);
  expect(result.issues).toContainEqual(expect.objectContaining({nodeId:'main',id:'main.codex.login',status:'fail'}));
  await api('workflows/'+flow.id+'/runs?preflight='+result.versionId,'POST',undefined,422);
  vi.unstubAllEnvs();
  const fake=fileURLToPath(new URL('./fixtures/fake-cli.mjs',import.meta.url));
  vi.stubEnv('KNOTU_TEST_CLI_CODEX',fake);
  await api('environment?refresh=1');
  result=await api('workflows/'+flow.id+'/preflight','POST');
  expect(result.blocked).toBe(false);
  expect(result.issues).toContainEqual(expect.objectContaining({nodeId:'main',status:'warn'}));
  const started=await api('workflows/'+flow.id+'/runs?preflight='+result.versionId,'POST',undefined,201);
  await runStatus(started.id,'done');
},15000);

test.each([
  ['none','codex','failed','fail','fail'],['wrong','codex','failed','ok','fail'],['ok','claude','done','ok','ok'],
  ['json','antigravity','done','skip','ok'],
] as const)('persists a deep check for %s with its four stage results',async(mode,cli,status,toolStatus,codeStatus)=>{
  vi.stubEnv('FAKE_DEEP',mode);
  const check=(await api('environment')).checks.find((check:{id:string})=>check.id===cli+'.deep');
  const accepted=await api('environment/repair','POST',{id:check.remedy.id,checkId:check.id,nonce:check.remedy.nonce});
  expect(accepted.deep[cli].status).toBe('running');
  const snapshot=await vi.waitFor(async()=>{
    const all=await api('environment/deep');
    expect(all[cli].status).toBe(status);
    return all[cli];
  },{timeout:8000});
  expect(snapshot.stages.map((stage:{status:string})=>stage.status)).toEqual(['ok','ok',toolStatus,codeStatus]);
  expect(JSON.parse(String(app.store.db.prepare('SELECT result FROM environment_deep WHERE cli=?').get(cli)?.result))).toEqual(snapshot);
},15000);

test('environment checks valid Git HEAD and reports dirt without blocking shared runs',async()=>{
  const base=await initArtifactRepo();
  const clean=checkMap(await api('environment'));
  expect(clean['host.git'].status).toBe('ok');
  expect(clean['host.head'].summary).toContain(base.slice(0,12));
  expect(clean['host.clean'].status).toBe('ok');
  await writeFile(join(directory,'not-committed.txt'),'scratch');
  const dirty=checkMap(await api('environment?refresh=1'));
  expect(dirty['host.clean'].status).toBe('warn');
  expect(dirty['host.tmp'].status).toBe('warn');
  expect(dirty['host.state'].status).toBe('ok');
},15000);

test('preflight ties missing Git and incompatible provider to the configured nodes',async()=>{
  const flow=await api('workflows','POST',{graph:linear('Requirements',
    agent('a','codex',{workspace:'worktree'}),agent('b','codex',{providerProfile:randomUUID()}))},201);
  const result=await api('workflows/'+flow.id+'/preflight','POST');
  expect(result.blocked).toBe(true);
  expect(result.issues).toEqual(expect.arrayContaining([
    expect.objectContaining({id:'a.worktree',nodeId:'a',status:'fail',fix:{text:expect.stringContaining('共享项目目录')}}),
    expect.objectContaining({id:'b.profile',nodeId:'b',status:'fail'}),
  ]));
},15000);

test('free detection and checked starts proceed while another workflow owns the only CLI slot',async()=>{
  await initArtifactRepo();
  await app.close();
  replaceApp(await startServer({workspace:directory,database:join(directory,'knotu.sqlite'),port:0,maxCli:1,environmentTimeout:2200}));
  const busy=await api('workflows','POST',{graph:linear('Busy',agent('a','codex',{permission:'read-only',prompt:'[node=a] [delay=30000]'}))},201);
  const next=await api('workflows','POST',{graph:linear('Second',agent('b','codex',{workspace:'worktree'}))},201);
  const a=await api('workflows/'+busy.id+'/runs','POST',undefined,201);
  await vi.waitFor(()=>expect(app.store.dispatches(a.id)[0]?.status).toBe('running'));
  const snapshot=checkMap(await api('environment?refresh=1'));
  expect(snapshot['codex.login'].status).toBe('ok');
  expect(snapshot['host.head'].status).toBe('ok');
  const check=await api('workflows/'+next.id+'/preflight','POST');
  expect(check.blocked).toBe(false);
  const b=await api('workflows/'+next.id+'/runs?preflight='+check.versionId,'POST',undefined,201);
  expect(app.store.dispatches(a.id)[0].status).toBe('running');
  expect(app.store.dispatches(b.id)).toHaveLength(0);
  await api('runs/'+a.id+'/pause','POST');
  await runStatus(b.id,'done');
},15000);

test.skipIf(!hasLinuxProbeShim)('cannot turn an unconfirmed HEAD or queued login timeout into a blocker',async()=>{
  await initArtifactRepo();
  await writeFile(join(directory,'git'),'#!/bin/sh\nexec "'+process.execPath+'" -e "setTimeout(()=>{},2000)"\n',{mode:0o700});
  await app.close();
  replaceApp(await startServer({workspace:directory,database:join(directory,'knotu.sqlite'),port:0,environmentTimeout:250}));
  const flow=await api('workflows','POST',{graph:linear('Unconfirmed HEAD',agent('a','codex',{workspace:'worktree'}))},201);
  const result=await api('workflows/'+flow.id+'/preflight','POST');
  expect(result.blocked).toBe(false);
  expect(result.issues).toEqual(expect.arrayContaining([
    expect.objectContaining({id:'a.host.head',status:'warn',summary:'检测未完成，可重试。'}),
    expect.objectContaining({id:'a.codex.login',status:'warn'}),
  ]));
},10000);

test.skipIf(!hasLinuxProbeShim)('force stops timed-out probes that ignore SIGTERM and releases both slots',async()=>{
  const path=process.env.PATH;
  const fixture=join(directory,'stubborn-git.cjs'), marker=join(directory,'probe-starts');
  await writeFile(fixture,`
    const {appendFileSync}=require('node:fs');
    process.on('SIGTERM',()=>appendFileSync(${JSON.stringify(marker)},'TERM '+process.pid+'\\n'));
    appendFileSync(${JSON.stringify(marker)},process.pid+'\\n');
    setInterval(()=>{},1000);
  `);
  const executable=join(directory,'git');
  await writeFile(executable,'#!/bin/sh\nexec "'+process.execPath+'" "'+fixture+'"\n',{mode:0o700});
  vi.stubEnv('PATH',[directory,path].join(delimiter));
  await app.close();
  replaceApp(await startServer({workspace:directory,database:join(directory,'knotu.sqlite'),port:0,environmentTimeout:900}));
  const starts=async()=>(await readFile(marker,'utf8').catch(()=>'')).trim().split('\n');
  const pids=async()=>(await starts()).filter(line=>/^\d+$/.test(line)).map(Number);
  try{
    const checks=checkMap(await api('environment?refresh=1'));
    expect(checks['host.git']).toMatchObject({status:'warn',summary:'检测未完成，可重试。'});
    const started=await pids();
    expect(started).toHaveLength(2);
    await vi.waitFor(async()=>{
      const lines=await starts();
      for(const pid of started){
        expect(lines).toContain('TERM '+pid);
        expect(()=>process.kill(pid,0)).toThrow(/ESRCH/);
      }
    },{timeout:2500});
    await unlink(executable);
    vi.stubEnv('PATH',path);
    const fresh=checkMap(await api('environment?refresh=1'));
    expect(fresh['host.git'].status).toBe('ok');
    expect(fresh['codex.login'].status).toBe('ok');
  }finally{
    for(const pid of await pids()){
      try{process.kill(pid,'SIGKILL');}catch{ /* Probe already exited. */ }
    }
  }
},10000);

test('requires a new or removed provider secret before changing its origin or kind',async()=>{
  const first=createServer((_request,response)=>response.writeHead(200).end());
  const headers:string[]=[];
  const second=createServer((request,response)=>{
    headers.push(String(request.headers.authorization??request.headers['x-api-key']??''));
    response.writeHead(200).end();
  });
  for(const server of [first,second])await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
  const url=(server:typeof first)=>'http://127.0.0.1:'+(server.address() as {port:number}).port;
  const config={name:'Origin',kind:'openai',baseUrl:url(first),model:'fixture'};
  try{
    const profile=await api('providers','POST',{...config,secret:'old-fixture-secret'},201);
    const endpoint='providers/'+profile.id;
    await api(endpoint,'PUT',{...config,baseUrl:url(first)+'/same-origin'});
    await api(endpoint,'PUT',{...config,baseUrl:url(second)},422);
    await api(endpoint,'PUT',{...config,kind:'anthropic'},422);
    await api('environment?refresh=1');
    expect(headers).toEqual([]);
    await api(endpoint,'PUT',{...config,baseUrl:url(second),secret:''});
    await api('environment?refresh=1');
    expect(headers).toEqual(['']);
    await api(endpoint,'PUT',{...config,kind:'anthropic',baseUrl:url(second),secret:'replacement-fixture'});
    await api('environment?refresh=1');
    expect(headers).toEqual(['','Bearer replacement-fixture']);
  }finally{
    for(const server of [first,second]){
      server.closeAllConnections();
      await new Promise<void>(done=>server.close(()=>done()));
    }
  }
},20000);

test('checks an Anthropic model list under its configured base path using both auth headers',async()=>{
  const secret='anthropic-fixture-key-not-for-output';
  let seen=false;
  const mock=createServer((request,response)=>{
    seen=request.method==='GET'&&request.url==='/gateway/v1/models'&&request.headers['x-api-key']===secret&&
      request.headers.authorization==='Bearer '+secret&&request.headers['anthropic-version']==='2023-06-01';
    response.writeHead(seen?200:401);
    response.end('private '+secret);
  });
  await new Promise<void>(resolve=>mock.listen(0,'127.0.0.1',resolve));
  try{
    const port=(mock.address() as {port:number}).port;
    vi.stubEnv('no_proxy','127.0.0.1');
    const profile=await api('providers','POST',{name:'Claude gateway',kind:'anthropic',model:'fixture',
      baseUrl:'http://127.0.0.1:'+port+'/gateway/',secret},201);
    const result=await api('environment');
    expect(seen).toBe(true);
    expect(checkMap(result)['provider.'+profile.id+'.auth'].status).toBe('ok');
    expect(JSON.stringify(result)).not.toContain(secret);
  }finally{
    mock.closeAllConnections();
    await new Promise<void>(resolve=>mock.close(()=>resolve()));
  }
},15000);

test('recognizes normalized loopback hostnames without trusting hostname prefixes',()=>{
  for(const hostname of ['127.0.0.1','127.255.0.4','[::1]','localhost','localhost.'])
    expect(isLoopbackHost(new URL('http://'+hostname).hostname)).toBe(true);
  for(const hostname of ['128.0.0.1','127.0.0.1.example.invalid','localhost.example.invalid','[::2]'])
    expect(isLoopbackHost(new URL('http://'+hostname).hostname)).toBe(false);
});

test('keeps model probes and secrets off HTTP_PROXY for loopback endpoints',async()=>{
  const secret='loopback-fixture-key';
  let proxyHits=0,originHits=0;
  const origin=createServer((request,response)=>{
    originHits++;
    response.writeHead(request.headers.authorization==='Bearer '+secret?200:401).end();
  });
  const proxy=createServer((_request,response)=>{proxyHits++;response.writeHead(401).end();});
  for(const server of [origin,proxy])await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const port=(origin.address() as {port:number}).port;
    const proxyPort=(proxy.address() as {port:number}).port;
    const profile=await api('providers','POST',{name:'Loopback probe',kind:'openai',model:'fixture',baseUrl:'http://127.0.0.1:'+port,secret},201);
    vi.stubEnv('HTTP_PROXY','http://127.0.0.1:'+proxyPort);
    vi.stubEnv('http_proxy',undefined);
    vi.stubEnv('no_proxy','example.invalid');
    const result=await api('environment?refresh=1');
    expect([proxyHits,originHits]).toEqual([0,1]);
    expect(checkMap(result)['provider.'+profile.id+'.auth'].status).toBe('ok');
    expect(JSON.stringify(result)).not.toContain(secret);
  }finally{
    for(const server of [origin,proxy]){
      server.closeAllConnections();
      await new Promise<void>(resolve=>server.close(()=>resolve()));
    }
  }
},15000);

const [proxyNodeMajor,proxyNodeMinor]=process.versions.node.split('.').map(Number);
test.skipIf(proxyNodeMajor===24&&proxyNodeMinor<5)('still uses the configured proxy for a non-loopback HTTPS probe',async()=>{
  let target='', exposed=false;
  const proxy=createServer();
  proxy.on('connect',(request,socket)=>{
    target=request.url??'';
    exposed=Boolean(request.headers.authorization||request.headers['x-api-key']);
    socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  });
  await new Promise<void>(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  try{
    vi.stubEnv('https_proxy','http://127.0.0.1:'+(proxy.address() as {port:number}).port);
    vi.stubEnv('no_proxy','127.0.0.1');
    const profile=await api('providers','POST',{name:'Proxy probe',kind:'anthropic',model:'fixture',
      baseUrl:'https://provider.invalid',secret:'secret-key'},201);
    const result=await api('environment?refresh=1');
    expect(target).toBe('provider.invalid:443');
    expect(exposed).toBe(false);
    expect(checkMap(result)['provider.'+profile.id+'.reach'].status).toBe('warn');
  }finally{await new Promise<void>(resolve=>proxy.close(()=>resolve()));}
},15000);

test.skipIf(!hasDebianApt)('names just the missing Claude dependency in summary and suggested command',async()=>{
  // Use only the bwrap test shim and the fake CLI entry points.
  const path=join(directory,'sandbox-path');
  const {mkdir}=await import('node:fs/promises');
  await mkdir(path);
  await writeFile(join(path,'bwrap'),'#!/bin/sh\nexit 0\n',{mode:0o700});
  vi.stubEnv('PATH',path);
  const check=checkMap(await api('environment'))['claude.permission.workspace-write'];
  expect(check).toMatchObject({status:'fail',summary:'Claude 终端沙箱缺少 socat。',fix:{command:'sudo apt install socat'}});
});

test('renders CLI card headings outside the site header styles',async()=>{
  const code=await readFile(new URL('../../../apps/web/agent-connections.js',import.meta.url),'utf8');
  const stop=new Error('Captured dialog markup');
  let markup='';
  expect(()=>runInNewContext(code+'\nopenEnvironment()',{
    cliTools:{codex:{title:'Codex',command:'codex',docs:'#'}},
    esc:String,cliBadge:()=>null,roleBadge:()=>'',
    openDialog(_title:string,body:string){markup=body;throw stop;},
  })).toThrow(stop);
  expect(markup).toMatch(/<div class="envCardHead">.*?<code data-env-path><\/code>.*?<div data-env-items>/s);
});

test('shows skipped repair outcomes as no repair needed in the notice and history badge',async()=>{
  const source=await readFile(new URL('../../../apps/web/agent-connections.js',import.meta.url),'utf8');
  const {notice,badge}=runInNewContext(source+'\n({notice:envRepairNotice,badge:envRepairBadge})',{esc:String}) as {
    notice:(entry:unknown)=>string;badge:(status:string,done:string,fail:string)=>string;
  };
  const result=notice({outcome:{status:'skipped',title:'CLI',summary:'已找到 CLI，无需安装。'},
    before:{summary:'找不到 CLI'},after:{summary:'Knotu 实际使用：/tmp/codex'}});
  expect(result).toContain('无需修复');
  expect(result).toContain('Knotu 实际使用：/tmp/codex');
  expect(result).not.toContain('修复失败');
  expect(badge('skipped','完成','失败')).toContain('data-state="skip"');
});

test('summarizes only operational checks and explains alternative provider login',async()=>{
  const code=await readFile(new URL('../../../apps/web/agent-connections.js',import.meta.url),'utf8');
  const status=runInNewContext(code+'\nenvironmentCardStatus') as (checks:{id:string;status:string}[])=>{status:string;label:string};
  const checklist=[{id:'codex.install',status:'ok'},{id:'codex.login',status:'ok'},
    {id:'codex.version',status:'warn'},{id:'codex.permission.read-only',status:'ok'},
    {id:'codex.permission.workspace-write-no-shell',status:'na'},{id:'codex.tools',status:'ok'}];
  expect(status(checklist)).toEqual({status:'ok',label:'可用'});
  expect(status([...checklist,{id:'codex.permission.workspace-write',status:'fail'}])).toEqual({status:'warn',label:'部分可用'});
  checklist[1]={id:'codex.login',status:'fail'};
  expect(status(checklist)).toEqual({status:'warn',label:'未登录（可改用提供方配置）'});
});

test('does not treat a zero exit status containing Not logged in as a Codex login',async()=>{
  vi.stubEnv('FAKE_PROBE_UNSIGNED','1');
  vi.stubEnv('FAKE_PROBE_LOGIN_EXIT_ZERO','1');
  const check=checkMap(await api('environment'))['codex.login'];
  expect(check).toMatchObject({status:'fail',summary:'Codex 尚未登录。',detail:expect.stringContaining('退出码 0')});
});

test('reports a non-repository even with working Git installed',async()=>{
  const checks=checkMap(await api('environment'));
  expect(checks['host.git'].status).toBe('ok');
  expect(checks['host.repository']).toMatchObject({status:'warn',summary:'项目不是可用的 Git 工作树。'});
});

test('rejects a missing installed CLI when starting without checked preflight',async()=>{
  isolateCliLookup(directory);
  vi.stubEnv('KNOTU_TEST_CLI_CODEX',undefined);
  await api('settings/clis','PUT',{cli:'codex',enabled:true});
  const flow=await api('workflows','POST',{graph:linear('Uninstalled',agent('a','codex'))},201);
  const result=await api('workflows/'+flow.id+'/runs','POST',undefined,422);
  expect(result.error).toContain('找不到所选 CLI');
  expect(app.store.listRuns(flow.id)).toHaveLength(0);
});

test('distinguishes untested versions under the same major from a major version change',async()=>{
  for(const [version,label] of [['0.173.0','同主版本未测，通常可用'],['1.0.0','跨主版本未测']] as const){
    vi.stubEnv('FAKE_PROBE_VERSION',version);
    const report=await api('environment?refresh=1');
    const result=report.checks.find((item:{id:string})=>item.id==='codex.version');
    expect(result).toMatchObject({status:'warn',summary:expect.stringContaining(label)});
  }
});

test('the public CLI directory distinguishes disabled binaries from missing ones',async()=>{
  await api('settings/clis','PUT',{cli:'codex',enabled:false});
  vi.stubEnv('KNOTU_TEST_CLI_CLAUDE',undefined);
  const {cliDirectory}=await api('status');
  expect(cliDirectory.map((entry:{id:string})=>entry.id)).toEqual(['codex','claude','antigravity']);
  expect(cliDirectory[0]).toMatchObject({id:'codex',label:'Codex CLI',command:'codex',enabled:false,available:true,reason:'已停用'});
  expect(cliDirectory[1]).toMatchObject({id:'claude',enabled:true,available:false,reason:'未安装'});
  expect(cliDirectory[1].permissions).toContainEqual(expect.objectContaining({id:'workspace-write-no-shell'}));
});
