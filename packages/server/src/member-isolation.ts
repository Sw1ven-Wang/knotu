import { homedir } from 'node:os';
import type { Cli } from '@weave/core';
import { spawnSync } from 'node:child_process';
import { constants, accessSync, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';

export const memberSlots=100;
export const slotName=(slot:number)=>'slot-'+String(slot).padStart(3,'0');
export const memberIsolationIssue='可写团队需要支持 mount namespace 的 Linux Bubblewrap，以隔离成员目录。';
export const containsPath=(root:string,path:string)=>{
  const tail=relative(root,path);
  return !isAbsolute(tail)&&tail!=='..'&&!tail.startsWith('..'+sep);
};

type Probe={outer?:string;nested:boolean};
const cached=new Map<string,Probe>();
export function invalidateSandboxCache(){cached.clear();}
export function probeBwrap(env=process.env,platform=process.platform):Probe{
  if(platform!=='linux')return {nested:false};
  const path=env.PATH??'';
  const previous=cached.get(path);
  if(previous)return previous;
  const candidates=path.split(delimiter).filter(isAbsolute).map(dir=>join(dir,'bwrap'));
  const flags=['--ro-bind','/','/','--dev','/dev','--unshare-pid','--proc','/proc','--'];
  const marker=['/bin/echo','weave-member-namespace'];
  const works=(command:string,args:string[])=>{
    const result=spawnSync(command,args,{encoding:'utf8',env,timeout:2000,maxBuffer:4096});
    return result.status===0&&result.stdout.trim()===marker[1];
  };
  const outer=candidates.find(candidate=>{
    try{return (accessSync(candidate,constants.X_OK),statSync(candidate).isFile())&&works(candidate,[...flags,...marker]);}
    catch{return false;}
  });
  const result={outer,nested:Boolean(outer&&works(outer,[...flags,outer,...flags,...marker]))};
  cached.set(path,result);
  return result;
}
export function staticIsolationWarning(cli?:Cli,permission?:string,enabled=true){
  const probe=probeBwrap();
  if(!probe.outer)return '外层隔离不可用：本机不支持 Bubblewrap / 非 Linux。静态回合使用 CLI 自身沙箱。';
  if(!enabled)return '已关闭静态回合外层隔离。';
  if(cli==='claude'&&(permission??'workspace-write')==='workspace-write'&&!probe.nested)
    return '外层隔离不可用：Claude 工作区写入需要嵌套命名空间。';
}
export function memberIsolationCommand(){return probeBwrap().outer;}

// Session transcripts and disposable CLI caches. Configuration and credentials remain read-only.
const cliState:Record<Cli,string[]> = {
  codex:['.codex/sessions','.codex/tmp','.codex/log','.codex/cache','.codex/thread-writer-locks'],
  claude:['.claude/projects','.claude/sessions','.claude/session-env','.claude/cache','.claude/paste-cache','.claude/transcripts'],
  antigravity:['.gemini/antigravity-cli/conversations','.gemini/antigravity-cli/cache','.gemini/antigravity-cli/log'],
};
function homeMounts(cli:Cli|undefined, protectedRoots:string[]){
  if(!cli)return [];
  const home=realpathSync(homedir());
  const mounts=['--ro-bind',home,home];
  for(const relativePath of cliState[cli]){
    const path=join(home,relativePath);
    if(!existsSync(path)||protectedRoots.some(root=>containsPath(root,path)||containsPath(path,root)))continue;
    if(statSync(path).isDirectory()&&realpathSync(path)===path)mounts.push('--bind',path,path);
  }
  return mounts;
}
const namespace=(command:string,readOnlyRoots:string[],cli?:Cli)=>[command,'--die-with-parent','--unshare-pid','--bind','/','/',
  '--dev','/dev','--proc','/proc',...homeMounts(cli,readOnlyRoots),...readOnlyRoots.flatMap(path=>['--ro-bind',path,path])];
const chdir=(cwd?:string)=>cwd?['--chdir',cwd]:[];
export function isolateRepository(command:string,cwd:string|undefined,readOnlyRoots:string[],cli?:Cli){
  return [...namespace(command,readOnlyRoots,cli),...chdir(cwd),'--'];
}

export function isolateTurn(command:string,options:{
  state:string;workspace:string;cwd?:string;checkout?:string;ownTurn?:string;
  blocked:string[];privateDirs:string[];readOnlyRoots:string[];readOnly:boolean;homeCli?:Cli;
}){
  const {workspace,cwd,checkout,ownTurn,readOnlyRoots,readOnly}=options;
  mkdirSync(options.state,{recursive:true,mode:0o700});
  const state=realpathSync(options.state);
  if(containsPath(state,workspace))throw Error('隔离状态根不能包含项目工作区。');
  const mounts=[...namespace(command,readOnlyRoots,options.homeCli),'--tmpfs',state];
  const covered=[state];
  for(const dir of options.privateDirs){
    if(!containsPath(state,dir))mkdirSync(dir,{recursive:true,mode:0o700});
    if(!existsSync(dir))continue;
    const path=realpathSync(dir);
    if(covered.some(root=>containsPath(root,path)))continue;
    if(containsPath(path,workspace))throw Error('隔离私有目录不能包含项目工作区。');
    mounts.push('--tmpfs',path);covered.push(path);
  }
  for(const entry of new Set(options.blocked)){
    if(!existsSync(entry))continue;
    const path=realpathSync(entry);
    if(covered.some(root=>containsPath(root,path)))continue;
    if(!statSync(path).isFile())continue;
    mounts.push('--ro-bind','/dev/null',path);
  }
  if(checkout)mounts.push(readOnly?'--ro-bind':'--bind',checkout,checkout);
  if(ownTurn)mounts.push('--ro-bind',ownTurn,ownTurn);
  return [...mounts,...chdir(cwd),'--'];
}
