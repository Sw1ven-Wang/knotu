import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, opendirSync, readlinkSync, realpathSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { git } from './worktrees.js';

const locations = [
  '.claude', '.codex', '.gemini', '.agents', '.agent', '.antigravity', '.mcp.json',
  'CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md', 'GEMINI.md',
];
const maxFiles=1024, largeFile=16*1024*1024, textLimit=1024*1024, snapshotTextLimit=4*textLimit;
type Format='sha1'|'sha256';
type Entry=[name:string,mode:boolean|'link',hash:string,info?:{size?:number;target?:string;kind?:'internal'|'external'|'broken'; external?:string;text?:string}];
type Scan={entries:Entry[];issue?:string;targets:string[]};
export const restrictedProjectConfig='!restricted';
const explicitTrust='!trusted:';
const inside=(root:string,path:string)=>{
  const part=relative(root,path);
  return !isAbsolute(part)&&part!=='..'&&!part.startsWith('..'+sep);
};
const hashBlob=(format:Format,content:Buffer)=>createHash(format).update('blob '+content.length+'\0').update(content).digest('hex');
const portable=(path:string)=>path.split(sep).join('/');

function configPaths(root:string,cwd:string){
  if(!inside(root,cwd))throw Error('目录不属于项目');
  const paths:string[]=[];
  for(let current=cwd;;current=dirname(current)){
    const prefix=portable(relative(root,current));
    paths.push(...locations.map(name=>prefix?prefix+'/'+name:name));
    if(current===root)return paths;
  }
}

function sharedConfigRoot(workspace:string){
  for(let current=workspace;;current=dirname(current)){
    if(current===homedir()&&current!==workspace)return workspace;
    if(lstatSync(join(current,'.git'),{throwIfNoEntry:false}))return current;
    if(dirname(current)===current)return workspace;
  }
}

function fileDigest(path:string,info:Stats,format:Format,withText=false){
  const file=openSync(path,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW|constants.O_NONBLOCK));
  try{
    const actual=fstatSync(file);
    if(!actual.isFile()||actual.size!==info.size||actual.ino!==info.ino||actual.dev!==info.dev)
      throw Error('读取期间文件已替换');
    const hash=createHash(format).update('blob '+actual.size+'\0');
    const block=Buffer.alloc(Math.min(64*1024,actual.size||1));
    const content=withText?Buffer.alloc(actual.size):undefined;
    let offset=0;
    while(offset<actual.size){
      const count=readSync(file,block,0,Math.min(block.length,actual.size-offset),offset);
      if(!count)throw Error('读取期间文件已变化');
      hash.update(block.subarray(0,count));
      if(content)block.copy(content,offset,0,count);
      offset+=count;
    }
    const end=fstatSync(file);
    if(end.size!==actual.size||end.mtimeMs!==actual.mtimeMs||end.ctimeMs!==actual.ctimeMs)
      throw Error('读取期间文件已变化');
    let text:string|undefined;
    if(content&&!content.includes(0)){
      try{text=new TextDecoder('utf-8',{fatal:true}).decode(content);}catch{ /* Binary configuration. */ }
    }
    return {hash:hash.digest('hex'),text};
  }finally{closeSync(file);}
}

function externalFingerprint(path:string,format:Format,withText:boolean):{hash:string;text?:string}{
  try{
    const resolved=realpathSync(path);
    const info=lstatSync(resolved);
    if(info.isFile()&&info.size<=textLimit)return fileDigest(resolved,info,format,withText);
    return {hash:JSON.stringify([info.isDirectory()?'directory':info.isFile()?'large file':'special',info.dev,info.ino,info.size,info.mtimeMs,info.ctimeMs])};
  }catch(error){
    return {hash:'unavailable:'+((error as NodeJS.ErrnoException).code??'unknown')};
  }
}

function fingerprint(root:string,paths:string[],format:Format):Scan{
  const entries:Entry[]=[],seen=new Set<string>(),targets=new Set<string>();
  let issue:string|undefined,textBytes=0;
  function visit(name:string){
    if(seen.has(name))return;
    if(seen.size>=maxFiles){issue??='项目配置超过 '+maxFiles+' 个条目。';return;}
    seen.add(name);
    const path=join(root,name);
    try{
      const info=lstatSync(path,{throwIfNoEntry:false});
      if(!info)return;
      if(info.isSymbolicLink()){
        const target=readlinkSync(path);
        let dest=resolve(dirname(path),target),kind:NonNullable<Entry[3]>['kind']='external';
        if(inside(root,dest)){
          try{
            dest=realpathSync(dest);
            if(inside(root,dest)){
              kind='internal';
              const relativeTarget=portable(relative(root,dest));
              if(relativeTarget&&relativeTarget!=='.git'&&!relativeTarget.startsWith('.git/')){
                targets.add(relativeTarget);visit(relativeTarget);
              }else issue??='项目配置链接目标超出可扫描范围：'+name;
            }
          }catch(error){
            if(['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code??''))kind='broken';
            else issue??='无法解析项目配置链接：'+name;
          }
        }
        if(kind==='external')issue??='存在指向项目之外的配置链接：'+name;
        const digest=kind==='external'?externalFingerprint(dest,format,textBytes+textLimit<=snapshotTextLimit):undefined;
        if(digest?.text!==undefined)textBytes+=Buffer.byteLength(digest.text);
        entries.push([name,'link',hashBlob(format,Buffer.from(target)),{
          target,kind,...(digest?{external:digest.hash,text:digest.text}:{})
        }]);
      }else if(info.isDirectory()){
        if(realpathSync(path)!==path)throw Error('重定向目录');
        const directory=opendirSync(path);
        try{
          for(let entry=directory.readSync();entry;entry=directory.readSync()){
            if(seen.size>=maxFiles){issue??='项目配置超过 '+maxFiles+' 个条目。';break;}
            visit(name+'/'+entry.name);
          }
        }finally{directory.closeSync();}
      }else if(info.isFile()){
        const {hash,text}=fileDigest(path,info,format,info.size<=textLimit&&textBytes+info.size<=snapshotTextLimit);
        const entry:Entry=[name,process.platform!=='win32'&&Boolean(info.mode&0o100),hash];
        if(text!==undefined){entry.push({text});textBytes+=info.size;}
        else if(info.size>largeFile)entry.push({size:info.size});
        entries.push(entry);
      }else throw Error('不支持的文件类型');
    }catch{issue??='无法读取项目配置：'+name;}
  }
  for(const name of paths)visit(name);
  entries.sort(([a],[b])=>a<b?-1:a>b?1:0);
  return {entries,issue,targets:[...targets]};
}

function encode({entries,issue}:Scan){
  return JSON.stringify(issue?{entries,issue}:entries);
}
export function snapshotProjectConfig(workspace:string){
  try{
    const root=sharedConfigRoot(workspace);
    return encode(fingerprint(root,configPaths(root,workspace),'sha256'));
  }catch{return JSON.stringify({entries:[],issue:'无法检查项目配置根目录。'});}
}
export function configSnapshotIssue(snapshot:string|null|undefined){
  if(!snapshot)return '无法读取项目配置快照。';
  if(snapshot===restrictedProjectConfig||snapshot.startsWith(explicitTrust))return undefined;
  const parsed=JSON.parse(snapshot);
  return Array.isArray(parsed)?undefined:parsed?.issue??'无法读取项目配置快照。';
}
export function trustProjectSnapshot(snapshot:string){
  return configSnapshotIssue(snapshot)?explicitTrust+snapshot:snapshot;
}
export function runProjectConfig(row:{project_config?:string|null;project_config_mode?:'trusted'|'restricted'|'pending'|null}){
  const value=row.project_config??null;
  if(row.project_config_mode)return {mode:row.project_config_mode,snapshot:value};
  if(value===restrictedProjectConfig)return {mode:'restricted' as const,snapshot:null};
  if(value?.startsWith(explicitTrust))return {mode:'trusted' as const,snapshot:value.slice(explicitTrust.length)};
  return {mode:value&&configSnapshotIssue(value)?'pending' as const:'trusted' as const,snapshot:value};
}

export function configEntries(snapshot:string|null|undefined){
  const value=snapshot?.startsWith(explicitTrust)?snapshot.slice(explicitTrust.length):snapshot;
  if(!value||value===restrictedProjectConfig)return new Map<string,Entry>();
  const parsed=JSON.parse(value);
  return new Map<string,Entry>((Array.isArray(parsed)?parsed:parsed?.entries??[]).map((entry:Entry)=>[entry[0],entry]));
}
export function configEntryIdentity(entry:Entry|null){
  if(!entry)return 'null';
  const [path,mode,hash,info]=entry;
  return JSON.stringify([path,mode,hash,info?.external]);
}

export function configChanges(previous:string|null|undefined,current:string|null|undefined){
  const before=configEntries(previous),after=configEntries(current);
  return [...new Set([...before.keys(),...after.keys()])].sort().flatMap(path=>{
    const from=before.get(path)??null,to=after.get(path)??null;
    return configEntryIdentity(from)===configEntryIdentity(to)?[]:[{path,from,to,change:from?to?'modified':'removed':'added'}];
  });
}
export function configRevision(snapshot:string|null){
  return createHash('sha256').update(JSON.stringify([configSnapshotIssue(snapshot),
    [...configEntries(snapshot).values()].map(configEntryIdentity)])).digest('hex');
}
export async function projectConfigMatches(cwd:string,base:string|null|undefined,initial:string|null|undefined,workspace:string,allowIssue=false){
  try{
    if(!base){
      if(initial===restrictedProjectConfig)return false;
      const root=sharedConfigRoot(workspace);
      const scan=fingerprint(root,configPaths(root,cwd),'sha256');
      if(initial?.startsWith(explicitTrust))return configRevision(encode(scan))===configRevision(initial.slice(explicitTrust.length));
      return (allowIssue||!scan.issue)&&configRevision(encode(scan))===configRevision(initial??'[]');
    }
    if(!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base))return false;
    const root=realpathSync((await git(cwd,['rev-parse','--show-toplevel'])).trim());
    const paths=configPaths(root,cwd);
    const scan=fingerprint(root,paths,base.length===40?'sha1':'sha256');
    if(scan.issue)return false;
    const tree=await git(cwd,['--literal-pathspecs','ls-tree','-rz','--full-tree',base,'--',...new Set([...paths,...scan.targets])]);
    const expected=tree.split('\0').filter(Boolean).map(line=>{
      const tab=line.indexOf('\t'),name=line.slice(tab+1);
      const [mode,type,hash]=line.slice(0,tab).split(' ');
      if(type!=='blob'||!['100644','100755','120000'].includes(mode))throw Error('Unsupported baseline config');
      return [name,mode==='120000'?'link':process.platform!=='win32'&&mode==='100755',hash];
    }).sort(([a],[b])=>String(a)<String(b)?-1:String(a)>String(b)?1:0);
    return JSON.stringify(scan.entries.map(entry=>entry.slice(0,3)))===JSON.stringify(expected);
  }catch{return false;}
}
