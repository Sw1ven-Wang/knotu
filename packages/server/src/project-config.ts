import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, readlink, realpath } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import type { BigIntStats } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { git } from './worktrees.js';

const locations = [
  '.claude', '.codex', '.gemini', '.agents', '.agent', '.antigravity', '.mcp.json',
  'CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md', 'GEMINI.md',
];
const maxFiles=1024, largeFile=16*1024*1024, textLimit=1024*1024, snapshotTextLimit=4*textLimit;
type Format='sha1'|'sha256';
type Entry=[name:string,mode:boolean|'link',hash:string,info?:{size?:number;target?:string;kind?:'internal'|'external'|'broken'; external?:string;externalTarget?:string;text?:string}];
type Scan={entries:Entry[];issue?:string;incomplete?:boolean;targets:string[]};
const maxScanBytes=64*1024*1024, maxScanMs=2500, maxCacheEntries=1024, maxCacheText=8*textLimit;
class ScanLimit extends Error {}
function scanBudget(){
  let remaining=maxScanBytes;
  const deadline=performance.now()+maxScanMs;
  return (bytes=0)=>{
    remaining-=bytes;
    if(remaining<0||performance.now()>deadline)throw new ScanLimit('项目配置扫描超过大小或时间上限。');
  };
}
const signature=(info:BigIntStats)=>[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':');
type Digest={hash:string;text?:string};
const digestCache=new Map<string,Digest>();
let cachedText=0;
const textSize=(entry:Digest)=>entry.text===undefined?0:Buffer.byteLength(entry.text);
function cacheDigest(key:string,digest:Digest){
  const previous=digestCache.get(key);
  if(previous)cachedText-=textSize(previous);
  digestCache.set(key,digest);
  cachedText+=textSize(digest);
  while(digestCache.size>maxCacheEntries||cachedText>maxCacheText){
    const oldest=digestCache.keys().next().value!;
    cachedText-=textSize(digestCache.get(oldest)!);
    digestCache.delete(oldest);
  }
}
async function optionalStat(path:string){
  try{return await lstat(path,{bigint:true});}
  catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;
    throw error;
  }
}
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

async function sharedConfigRoot(workspace:string){
  for(let current=workspace;;current=dirname(current)){
    if(current===homedir()&&current!==workspace)return workspace;
    if(await optionalStat(join(current,'.git')))return current;
    if(dirname(current)===current)return workspace;
  }
}

async function fileDigest(path:string,info:BigIntStats,format:Format,budget:ReturnType<typeof scanBudget>,withText=false){
  const identity=signature(info),key=[format,identity,withText].join('/');
  const cached=digestCache.get(key);
  const size=Number(info.size);
  budget(cached?0:size);
  const file=await open(path,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW|constants.O_NONBLOCK));
  try{
    const actual=await file.stat({bigint:true});
    if(!actual.isFile()||signature(actual)!==identity)
      throw Error('读取期间文件已替换');
    if(cached)return cached;
    const hash=createHash(format).update('blob '+size+'\0');
    const block=Buffer.alloc(Math.min(64*1024,size||1));
    const content=withText?Buffer.alloc(size):undefined;
    let offset=0;
    while(offset<size){
      budget();
      const {bytesRead:count}=await file.read(block,0,Math.min(block.length,size-offset),offset);
      if(!count)throw Error('读取期间文件已变化');
      hash.update(block.subarray(0,count));
      if(content)block.copy(content,offset,0,count);
      offset+=count;
    }
    const end=await file.stat({bigint:true});
    if(signature(end)!==identity)
      throw Error('读取期间文件已变化');
    let text:string|undefined;
    if(content&&!content.includes(0)){
      try{text=new TextDecoder('utf-8',{fatal:true}).decode(content);}catch{ /* Binary configuration. */ }
    }
    const digest={hash:hash.digest('hex'),text};
    cacheDigest(key,digest);
    return digest;
  }finally{await file.close();}
}

async function externalFingerprint(path:string,format:Format,budget:ReturnType<typeof scanBudget>,remainingText:number){
  try{
    const resolved=await realpath(path);
    const info=await lstat(resolved,{bigint:true});
    if(info.isFile()&&info.size<=textLimit){
      const {hash,text}=await fileDigest(resolved,info,format,budget,info.size<=remainingText);
      return {external:'file:'+hash,externalTarget:resolved,text};
    }
    return {external:JSON.stringify([info.isDirectory()?'directory':info.isFile()?'large file':'special',signature(info)]),externalTarget:resolved};
  }catch(error){
    const code=(error as NodeJS.ErrnoException).code;
    if(code!=='ENOENT'&&code!=='ENOTDIR')throw error;
    return {external:'unavailable:'+code,externalTarget:path};
  }
}

async function fingerprint(root:string,paths:string[],format:Format):Promise<Scan>{
  const entries:Entry[]=[],seen=new Set<string>(),targets=new Set<string>();
  let issue:string|undefined,textBytes=0,incomplete=false;
  const budget=scanBudget();
  const hitLimit=()=>new ScanLimit('项目配置超过 '+maxFiles+' 个条目。');
  async function visit(name:string){
    budget();
    if(seen.has(name))return;
    if(seen.size>=maxFiles)throw hitLimit();
    seen.add(name);
    const path=join(root,name);
    try{
      const info=await optionalStat(path);
      if(!info)return;
      if(info.isSymbolicLink()){
        const target=await readlink(path);
        let dest=resolve(dirname(path),target),kind:NonNullable<Entry[3]>['kind']='external';
        if(inside(root,dest)){
          try{
            dest=await realpath(dest);
            if(inside(root,dest)){
              kind='internal';
              const relativeTarget=portable(relative(root,dest));
              if(relativeTarget&&relativeTarget!=='.git'&&!relativeTarget.startsWith('.git/')){
                targets.add(relativeTarget);await visit(relativeTarget);
              }else{incomplete=true;issue??='项目配置链接目标超出可扫描范围：'+name;}
            }
          }catch(error){
            if(error instanceof ScanLimit)throw error;
            if(['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code??''))kind='broken';
            else{incomplete=true;issue??='无法解析项目配置链接：'+name;}
          }
        }
        if(kind==='external')issue??='存在指向项目之外的配置链接：'+name;
        const metadata=kind==='external'?await externalFingerprint(dest,format,budget,snapshotTextLimit-textBytes):undefined;
        if(metadata?.text!==undefined)textBytes+=Buffer.byteLength(metadata.text);
        entries.push([name,'link',hashBlob(format,Buffer.from(target)),{target,kind,...metadata}]);
      }else if(info.isDirectory()){
        if(await realpath(path)!==path)throw Error('重定向目录');
        const children:string[]=[];
        const directory=await opendir(path);
        for await (const entry of directory){
          budget();
          if(seen.size+children.length>=maxFiles)throw hitLimit();
          children.push(entry.name);
        }
        for(const child of children.sort())await visit(name+'/'+child);
      }else if(info.isFile()){
        const size=Number(info.size);
        const {hash,text}=await fileDigest(path,info,format,budget,size<=textLimit&&textBytes+size<=snapshotTextLimit);
        const entry:Entry=[name,process.platform!=='win32'&&Boolean(info.mode&0o100n),hash];
        if(text!==undefined){entry.push({text});textBytes+=size;}
        else if(size>largeFile)entry.push({size});
        entries.push(entry);
      }else throw Error('不支持的文件类型');
    }catch(error){
      if(error instanceof ScanLimit)throw error;
      incomplete=true;
      issue??='无法读取项目配置：'+name;
    }
  }
  try{for(const name of paths)await visit(name);}
  catch(error){
    if(!(error instanceof ScanLimit))throw error;
    issue=error.message;
    incomplete=true;
  }
  entries.sort(([a],[b])=>a<b?-1:a>b?1:0);
  return {entries,issue,incomplete,targets:[...targets]};
}

function encode({entries,issue,incomplete}:Scan){
  return JSON.stringify(issue?{entries,issue,...(incomplete?{incomplete:true}:{})}:entries);
}
function withinScanDeadline<T>(run:Promise<T>,fallback:T){
  let timer:NodeJS.Timeout|undefined;
  const overdue=new Promise<T>(resolve=>{
    timer=setTimeout(()=>resolve(fallback),maxScanMs);
    timer.unref();
  });
  return Promise.race([run,overdue]).finally(()=>clearTimeout(timer));
}
const scanTimedOut={entries:[],targets:[],issue:'项目配置扫描超过时间上限。',incomplete:true};
const scans=new Map<string,Promise<Scan>>();
function sharedScan(root:string,cwd:string,format:Format){
  const key=JSON.stringify([root,cwd,format]);
  let scan=scans.get(key);
  if(!scan){
    const operation=fingerprint(root,configPaths(root,cwd),format).finally(()=>{scans.delete(key);});
    scan=withinScanDeadline(operation,scanTimedOut);
    scans.set(key,scan);
  }
  return scan;
}
const snapshots=new Map<string,Promise<string>>();
export function snapshotProjectConfig(workspace:string){
  let snapshot=snapshots.get(workspace);
  if(!snapshot){
    const operation=sharedConfigRoot(workspace).then(async root=>encode(await sharedScan(root,workspace,'sha256')))
      .catch(()=>JSON.stringify({entries:[],issue:'无法检查项目配置根目录。',incomplete:true}))
      .finally(()=>{snapshots.delete(workspace);});
    snapshot=withinScanDeadline(operation,encode(scanTimedOut));
    snapshots.set(workspace,snapshot);
  }
  return snapshot;
}
export function configSnapshotIncomplete(snapshot:string|null|undefined){
  if(!snapshot||snapshot==='null')return true;
  if(snapshot===restrictedProjectConfig)return false;
  const value=snapshot.startsWith(explicitTrust)?snapshot.slice(explicitTrust.length):snapshot;
  return JSON.parse(value)?.incomplete===true;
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
function externalTargets(entries:Iterable<Entry>){
  return [...new Set(Array.from(entries).flatMap(([, , , info])=>info?.externalTarget?[info.externalTarget]:[]))];
}

export function configEntryIdentity(entry:Entry|null){
  if(!entry)return 'null';
  const [path,mode,hash,info]=entry;
  return JSON.stringify([path,mode,hash,info?.kind,info?.external,...(info?.externalTarget?[info.externalTarget]:[])]);
}

export function configChanges(previous:string|null|undefined,current:string|null|undefined){
  const before=configEntries(previous),after=configEntries(current);
  return [...new Set([...before.keys(),...after.keys()])].sort().flatMap(path=>{
    const from=before.get(path)??null,to=after.get(path)??null;
    return configEntryIdentity(from)===configEntryIdentity(to)?[]:[{path,from,to,change:from?to?'modified':'removed':'added'}];
  });
}
export function configRevision(snapshot:string|null){
  return createHash('sha256').update(JSON.stringify([configSnapshotIssue(snapshot),configSnapshotIncomplete(snapshot),
    [...configEntries(snapshot).values()].map(configEntryIdentity)])).digest('hex');
}
export function sharedProjectConfigMatches(current:string|null,initial:string|null|undefined,allowIssue=false){
  if(initial===restrictedProjectConfig||configSnapshotIncomplete(current))return false;
  if(initial?.startsWith(explicitTrust))return configRevision(current)===configRevision(initial.slice(explicitTrust.length));
  return (allowIssue||!configSnapshotIssue(current))&&configRevision(current)===configRevision(initial??'[]');
}

export async function projectConfigStatus(cwd:string,base:string|null|undefined,initial:string|null|undefined,workspace:string,allowIssue=false,
  sharedSnapshot?:string){
  try{
    if(!base){
      const current=sharedSnapshot??(cwd===workspace?await snapshotProjectConfig(workspace):
        encode(await sharedScan(await sharedConfigRoot(workspace),cwd,'sha256')));
      return {matches:sharedProjectConfigMatches(current,initial,allowIssue),paths:configChanges(initial,current).map(item=>item.path),
        issue:configSnapshotIssue(current),externalTargets:externalTargets(configEntries(current).values())};
    }
    if(!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base))throw Error('Invalid config baseline');
    const root=await realpath((await git(cwd,['rev-parse','--show-toplevel'])).trim());
    const paths=configPaths(root,cwd);
    const scan=await sharedScan(root,cwd,base.length===40?'sha1':'sha256');
    const tree=await git(cwd,['--literal-pathspecs','ls-tree','-rz','--full-tree',base,'--',...new Set([...paths,...scan.targets])]);
    const expected=tree.split('\0').filter(Boolean).map(line=>{
      const tab=line.indexOf('\t'),name=line.slice(tab+1);
      const [mode,type,hash]=line.slice(0,tab).split(' ');
      if(type!=='blob'||!['100644','100755','120000'].includes(mode))throw Error('Unsupported baseline config');
      return [name,mode==='120000'?'link':process.platform!=='win32'&&mode==='100755',hash];
    }).sort(([a],[b])=>String(a)<String(b)?-1:String(a)>String(b)?1:0);
    const before=new Map(expected.map(entry=>[String(entry[0]),JSON.stringify(entry)]));
    const after=new Map(scan.entries.map(entry=>[entry[0],JSON.stringify(entry.slice(0,3))]));
    const changed=[...new Set([...before.keys(),...after.keys()])].filter(name=>before.get(name)!==after.get(name)).sort();
    return {matches:!scan.issue&&!changed.length,paths:changed,issue:scan.issue,externalTargets:externalTargets(scan.entries)};
  }catch{return {matches:false,paths:[],issue:'无法检查执行目录的项目配置。'};}
}

export async function projectConfigMatches(...args:Parameters<typeof projectConfigStatus>){
  return (await projectConfigStatus(...args)).matches;
}
