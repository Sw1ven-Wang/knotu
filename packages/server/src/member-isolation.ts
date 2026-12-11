import { adapters } from './adapters/index.js';
import { homedir } from 'node:os';
import type { Cli, Permission } from '@knotu/core';
import { spawnSync } from 'node:child_process';
import { constants, accessSync, existsSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const memberSlots=100;
export const slotName=(slot:number)=>'slot-'+String(slot).padStart(3,'0');
export const memberIsolationIssue='可写团队需要支持 mount namespace 的 Linux Bubblewrap，以隔离成员目录。';
export const containsPath=(root:string,path:string)=>{
  const tail=relative(root,path);
  return !isAbsolute(tail)&&tail!=='..'&&!tail.startsWith('..'+sep);
};

type Probe={outer?:string;nested:boolean;sizedTmp?:boolean};
export const codexSystemTmpLimit=256*1024*1024;
const cached=new Map<string,Probe>();
export function invalidateSandboxCache(){cached.clear();}
export function probeBwrap(env=process.env,platform=process.platform):Probe{
  if(platform!=='linux')return {nested:false};
  const path=env.PATH??'';
  const previous=cached.get(path);
  if(previous)return previous;
  const candidates=path.split(delimiter).filter(isAbsolute).map(dir=>join(dir,'bwrap'));
  const flags=['--ro-bind','/','/','--dev','/dev','--unshare-pid','--proc','/proc','--'];
  const marker=['/bin/echo','knotu-member-namespace'];
  const works=(command:string,args:string[])=>{
    const result=spawnSync(command,args,{encoding:'utf8',env,timeout:2000,maxBuffer:4096});
    return result.status===0&&result.stdout.trim()===marker[1];
  };
  const outer=candidates.find(candidate=>{
    try{return (accessSync(candidate,constants.X_OK),statSync(candidate).isFile())&&works(candidate,[...flags,...marker]);}
    catch{return false;}
  });
  const nested=Boolean(outer&&works(outer,[...flags,outer,...flags,...marker]));
  const sizedTmp=Boolean(outer&&works(outer,[...flags.slice(0,-1),'--size','1048576','--tmpfs','/tmp','--',...marker]));
  const result={outer,nested,sizedTmp};
  cached.set(path,result);
  return result;
}
export type HomeIsolationStatus='isolated'|'no-outer'|'no-nested'|'disabled'|'full'|'read-only';
export function homeIsolationStatus(cli:Cli|undefined,permission:Permission|undefined,enabled:boolean,probe=probeBwrap()):HomeIsolationStatus{
  if(permission==='full')return 'full';
  if(!probe.outer)return 'no-outer';
  if(!enabled)return 'disabled';
  if(cli&&(permission??'workspace-write')==='workspace-write'&&adapters[cli].nestedWriteIssue&&!probe.nested)return 'no-nested';
  return permission==='read-only'?'read-only':'isolated';
}
export function homeIsolationMessage(status:HomeIsolationStatus){
  return {
    isolated:'外层 HOME 隔离已启用，项目和 CLI 指定状态目录可写，认证刷新请在回合外重新登录。',
    'no-outer':'外层隔离不可用：本机不支持 Bubblewrap / 非 Linux。HOME 外层写入保护未生效，静态回合使用 CLI 自身沙箱。',
    'no-nested':'嵌套隔离不可用，当前回合的 HOME 外层写入保护未生效。',
    disabled:'已关闭静态可写回合的 HOME 外层保护，仓库保护仍按权限档生效。',
    full:'完全访问模式的 HOME 未受外层写入限制。',
    'read-only':'只读回合使用当前平台的只读隔离。',
  }[status];
}
export function staticIsolationWarning(cli?:Cli,permission?:Permission,enabled=true){
  const status=homeIsolationStatus(cli,permission,enabled);
  if(status==='isolated'||status==='read-only')return;
  const nestedIssue=status==='no-nested'&&cli?adapters[cli].nestedWriteIssue?.static:undefined;
  return [nestedIssue,homeIsolationMessage(status)].filter(Boolean).join(' ');
}
export function memberIsolationCommand(){return probeBwrap().outer;}

const overlaps=(a:string,b:string)=>containsPath(a,b)||containsPath(b,a);
const ro=(path:string)=>['--ro-bind',path,path];
const rw=(path:string)=>['--bind',path,path];

function trustedDirectory(path:string,allowCreate:boolean){
  if(allowCreate&&!existsSync(path)){
    try{mkdirSync(path,{mode:0o700});}
    catch(error){
      if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
    }
  }
  const stat=lstatSync(path);
  if(!stat.isDirectory()||realpathSync(path)!==path||stat.uid!==process.getuid?.()||(stat.mode&0o022)!==0)
    throw Error('目录必须由当前用户拥有，且不得重定向或允许其他用户写入。');
  return path;
}

export function homeMounts(cli:Cli|undefined,protectedRoots:string[],boundedWrite=false){
  if(!cli)return {mounts:[],directories:[]};
  const home=realpathSync(homedir());
  const adapter=adapters[cli],variable=adapter.homeConfigVariable;
  const configName=adapter.writableHome[0]?.split('/')[0];
  const configRoot=configName?join(home,configName):undefined;
  const custom=variable&&process.env[variable];
  if(custom&&configName&&(!isAbsolute(custom)||resolve(custom)!==join(homedir(),configName)&&resolve(custom)!==configRoot))
    throw Error(adapter.label+' 的 '+variable+' 自定义配置根不受外层 HOME 隔离支持。请使用默认目录。');
  const mounts=ro(home),directories:string[]=[];
  if(boundedWrite)trustedDirectory(home,false);
  for(const relativePath of adapter.writableHome){
    const path=join(home,relativePath);
    if(protectedRoots.some(root=>overlaps(root,path)))continue;
    try{
      if(boundedWrite){
        let current=home;
        for(const name of relativePath.split('/'))current=trustedDirectory(join(current,name),true);
      }else if(!existsSync(path)||!statSync(path).isDirectory()||realpathSync(path)!==path)continue;
      mounts.push(...rw(path));
      directories.push(path);
    }catch(error){
      const detail=error instanceof Error?error.message:String(error);
      throw Error(adapter.label+' HOME 状态目录 '+relativePath+' 无法安全准备。'+detail);
    }
  }
  if(configRoot&&adapter.isolatedState){
    if(protectedRoots.some(root=>overlaps(root,configRoot)))
      throw Error(adapter.label+' 配置目录与受保护路径相交。');
    trustedDirectory(configRoot,true);
  }
  return {home,mounts,directories,configRoot};
}
const namespace=(command:string,readOnlyRoots:string[],home:string[]=[],readOnlyHost=false,temporary:string[]=[])=>[
  command,'--die-with-parent','--unshare-pid',readOnlyHost?'--ro-bind':'--bind','/','/',
  '--dev','/dev','--proc','/proc',...temporary,...home,...readOnlyRoots.flatMap(ro)
];
const chdir=(cwd?:string)=>cwd?['--chdir',cwd]:[];
export function isolateRepository(command:string,cwd:string|undefined,readOnlyRoots:string[],home?:string[]){
  return [...namespace(command,readOnlyRoots,home),...chdir(cwd),'--'];
}

function externalLocation(path:string){
  let ancestor=path;
  for(;;){
    try{return join(realpathSync(ancestor),relative(ancestor,path));}
    catch(error){
      const code=(error as NodeJS.ErrnoException).code;
      const parent=resolve(ancestor,'..');
      if((code!=='ENOENT'&&code!=='ENOTDIR')||parent===ancestor)throw error;
      ancestor=parent;
    }
  }
}

export function isolateTurn(command:string,options:{
  state:string;workspace:string;cwd?:string;checkout?:string;ownTurn?:string;
  blocked:string[];privateDirs:string[];readOnlyRoots:string[];readOnly:boolean;
  home?:ReturnType<typeof homeMounts>;boundedWrite?:boolean;externalTargets?:readonly string[];protectCheckoutMetadata?:boolean;
  systemTmpResources?:readonly string[];systemTmpLimited?:boolean;
}){
  const {workspace,cwd,checkout,ownTurn,readOnlyRoots,readOnly}=options;
  mkdirSync(options.state,{recursive:true,mode:0o700});
  const state=realpathSync(options.state);
  if(containsPath(state,workspace))throw Error('隔离状态根不能包含项目工作区。');
  const writable=options.boundedWrite?realpathSync(checkout??workspace):undefined;
  if(writable&&options.home?.home&&containsPath(writable,options.home.home))
    throw Error('外层 HOME 隔离不能将 HOME 或其祖先作为可写项目。');
  if(writable&&options.home?.home){
    const home=options.home.home;
    const configRoots=new Set(Object.values(adapters).flatMap(adapter=>adapter.writableHome.map(path=>path.split('/')[0])));
    if([...configRoots].some(name=>overlaps(join(home,name),writable)))
      throw Error('外层 HOME 隔离不能将 CLI 配置目录作为可写项目。');
  }
  const writableRoots=[...(options.home?.directories??[]),...(writable?[writable]:[])];
  if(writable)for(const target of options.externalTargets??[]){
    const location=externalLocation(target),entry=existsSync(location)?statSync(location):undefined;
    if(writableRoots.some(root=>overlaps(root,location))||(entry?.isFile()&&entry.nlink>1))
      throw Error('外部项目配置目标与可写区域重叠或带有硬链接，无法保证只读。');
  }
  const systemTmp=options.systemTmpResources?realpathSync('/tmp'):undefined;
  const temporary=systemTmp?[
    // Codex creates helper binaries and synthetic inner mount targets in the system temporary directory.
    ...(options.systemTmpLimited?['--size',String(codexSystemTmpLimit)]:[]),
    '--perms','01777','--tmpfs',systemTmp,
    ...[...new Set([...options.systemTmpResources!,...(options.externalTargets??[])])].flatMap(path=>{
      if(path===systemTmp||!containsPath(systemTmp,path)||!existsSync(path))return [];
      return ro(path);
    }),
  ]:[];
  const mounts=namespace(command,readOnlyRoots,options.home?.mounts,options.boundedWrite,temporary);
  if(writable&&!checkout)mounts.push(...rw(writable),...readOnlyRoots.flatMap(ro));
  mounts.push('--tmpfs',state);
  const covered=[state];
  for(const dir of options.privateDirs){
    if(!containsPath(state,dir))mkdirSync(dir,{recursive:true,mode:0o700});
    if(!existsSync(dir))continue;
    const path=realpathSync(dir);
    if(covered.some(root=>containsPath(root,path)))continue;
    if(containsPath(path,workspace))throw Error('隔离私有目录不能包含项目工作区。');
    mounts.push('--tmpfs',path);covered.push(path);
  }
  if(checkout){
    mounts.push(...(readOnly?ro(checkout):rw(checkout)));
    if(options.protectCheckoutMetadata){
      const metadata=join(checkout,'.git');
      if(existsSync(metadata))mounts.push(...ro(metadata));
    }
  }
  for(const entry of new Set(options.blocked)){
    if(!existsSync(entry))continue;
    const path=realpathSync(entry);
    if(containsPath(state,path)||options.privateDirs.some(dir=>containsPath(dir,path)))continue;
    if(!statSync(path).isFile())continue;
    mounts.push('--ro-bind','/dev/null',path);
  }
  if(ownTurn)mounts.push('--ro-bind',ownTurn,ownTurn);
  return [...mounts,...chdir(cwd),'--'];
}
