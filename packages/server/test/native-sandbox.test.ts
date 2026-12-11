import { execFileSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { adapters } from '../src/adapters/index.js';
import { homeMounts, isolateTurn, probeBwrap } from '../src/member-isolation.js';

function nativeExecutable(name:string){
  if(process.platform!=='linux')return;
  return (process.env.PATH??'').split(delimiter).filter(isAbsolute).map(dir=>join(dir,name)).find(path=>{
    try{accessSync(path,constants.X_OK);return true;}catch{return false;}
  });
}

const outer=probeBwrap().outer;
const codex=nativeExecutable('codex');

// Exercise only the native sandbox subcommand; it never starts a model turn.
test.skipIf(!outer||!codex)('native Codex creates a file through its inner sandbox with a private system tmp',async()=>{
  const root=await mkdtemp(join(tmpdir(),'weave-native-codex-'));
  try{
    const home=join(root,'home'),workspace=join(root,'workspace'),temp=join(root,'turn'),state=join(root,'state');
    await Promise.all([home,workspace,temp].map(path=>mkdir(path,{mode:0o700})));
    vi.stubEnv('HOME',home);
    vi.stubEnv('CODEX_HOME',undefined);
    const mounts=homeMounts('codex',[workspace,state],true);
    const launcher=isolateTurn(outer!,{
      state,workspace,cwd:workspace,blocked:[],privateDirs:[],readOnlyRoots:[],readOnly:false,
      home:mounts,boundedWrite:true,systemTmpResources:adapters.codex.privateSystemTmp?[codex!]:undefined,
    });
    const prepared=await adapters.codex.isolatedState!.prepare(join(root,'private-sqlite'),temp,mounts.configRoot!);
    const hostProbe=join(root,'host-marker');
    await writeFile(hostProbe,'host');
    const marker=join(workspace,'native-marker');
    execFileSync(launcher[0],[
      ...launcher.slice(1,-1),'--bind',temp,temp,...prepared.mounts,'--',
      codex!,'sandbox','--permission-profile',':workspace','--cd',workspace,'--',
      '/bin/sh','-ec','printf sandbox-ok > "$1"; test ! -e "$2"','weave-native-probe',marker,hostProbe,
    ],{env:{PATH:process.env.PATH,HOME:home,TMPDIR:temp,...prepared.env},timeout:10000});
    expect(await readFile(marker,'utf8')).toBe('sandbox-ok');
    expect(await readFile(hostProbe,'utf8')).toBe('host');
  }finally{
    vi.unstubAllEnvs();
    await rm(root,{recursive:true,force:true});
  }
},15000);

const claude=nativeExecutable('claude');

test.skipIf(!outer||!claude||!adapters.claude.sandbox?.().available)('native Claude accepts the generated settings on a control-only startup',async()=>{
  const root=await mkdtemp(join(tmpdir(),'weave-native-claude-'));
  try{
    const home=join(root,'home'),workspace=join(root,'workspace'),temp=join(root,'turn'),state=join(root,'state');
    await Promise.all([home,workspace,temp].map(path=>mkdir(path,{mode:0o700})));
    vi.stubEnv('HOME',home);
    vi.stubEnv('CLAUDE_CONFIG_DIR',undefined);
    const mounts=homeMounts('claude',[workspace,state],true);
    const {launch}=await adapters.claude.prepareLaunch!({
      cwd:workspace,prompt:'',env:{},signal:new AbortController().signal,permission:'workspace-write',
      denyRead:[join(state,'private.sqlite')],
    },temp,false,()=>({args:[],env:{}}));
    const command=isolateTurn(outer!,{
      state,workspace,cwd:workspace,blocked:[],privateDirs:[],readOnlyRoots:[],readOnly:false,
      home:mounts,boundedWrite:true,
    });
    // Send only the SDK initialization handshake. There is no user message or provider credential.
    const initialize={type:'control_request',request_id:'weave-settings',request:{subtype:'initialize'}};
    const stdout=execFileSync(command[0],[
      ...command.slice(1,-1),'--bind',temp,temp,'--',claude!,'-p','--tools','',
      '--setting-sources','user','--no-session-persistence','--strict-mcp-config','--mcp-config','{"mcpServers":{}}',
      '--input-format','stream-json','--output-format','stream-json','--verbose',...launch.args,
    ],{input:JSON.stringify(initialize)+'\n',env:{PATH:process.env.PATH,HOME:home,TMPDIR:temp},
      timeout:12000,encoding:'utf8',maxBuffer:2*1024*1024});
    const messages=stdout.trim().split('\n').map(line=>JSON.parse(line));
    expect(messages).toContainEqual(expect.objectContaining({type:'control_response',response:expect.objectContaining({
      subtype:'success',request_id:'weave-settings',
    })}));
  }finally{
    vi.unstubAllEnvs();
    await rm(root,{recursive:true,force:true});
  }
},17000);
