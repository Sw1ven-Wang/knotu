import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, readlink, realpath } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import type { BigIntStats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { git } from './worktrees.js';

const locations = [
  '.claude', '.codex', '.gemini', '.agents', '.agent', '.antigravity', '.mcp.json',
  'CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md', 'GEMINI.md',
];
const excludedDiscoveryDirectories=new Set(['.git','node_modules','.venv','venv','target','dist','build','__pycache__','.next','.cache','coverage']);
const instructionNames=new Set(locations.filter(name=>name.endsWith('.md')));
const scope='descendant-instructions-v1';
const maxDirectories=2048, maxDiscoveryEntries=32000, maxGitTreeBytes=4*1024*1024;
const maxFiles=1024, externalHashLimit=1024*1024, previewLimit=64*1024;
type Format='sha1'|'sha256';
type Entry=[name:string,mode:boolean|'link',hash:string,info?:{size?:number;target?:string;kind?:'internal'|'external'|'broken'; external?:string;externalTarget?:string}];
type Scan={entries:Entry[];issue?:string;incomplete?:boolean;targets:string[]};
const maxScanBytes=64*1024*1024, maxScanMs=2500, maxCacheEntries=1024;
class ScanLimit extends Error {}
function scanBudget(){
  let remaining=maxScanBytes;
  const deadline=performance.now()+maxScanMs;
  return (bytes=0)=>{
    remaining-=bytes;
    if(remaining<0)throw new ScanLimit('项目配置扫描超过 64 MiB 读取上限。');
    if(performance.now()>deadline)throw new ScanLimit('项目配置扫描超过 2.5 秒时间上限。');
  };
}
const signature=(info:BigIntStats)=>[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':');
const digestCache=new Map<string,string>();
function cacheDigest(key:string,hash:string){
  digestCache.set(key,hash);
  if(digestCache.size>maxCacheEntries)digestCache.delete(digestCache.keys().next().value!);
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

async function fileDigest(path:string,info:BigIntStats,format:Format,budget:ReturnType<typeof scanBudget>,content?:Buffer){
  const identity=signature(info),key=[format,identity].join('/');
  // A recent rewrite can share the same timestamp on filesystems with coarse clocks.
  const cacheable=Date.now()-Number(info.ctimeMs)>2000;
  const cached=cacheable&&!content?digestCache.get(key):undefined;
  const size=Number(info.size);
  budget(cached?0:size);
  const file=await open(path,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW|constants.O_NONBLOCK));
  try{
    const actual=await file.stat({bigint:true});
    if(!actual.isFile()||signature(actual)!==identity)
      throw Error('读取期间文件已替换');
    if(content&&process.platform==='linux'&&await realpath('/proc/self/fd/'+file.fd)!==path)
      throw Error('预览路径已变化');
    if(cached)return cached;
    const hash=createHash(format).update('blob '+size+'\0');
    const block=Buffer.alloc(Math.min(64*1024,size||1));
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
    const digest=hash.digest('hex');
    if(cacheable)cacheDigest(key,digest);
    return digest;
  }finally{await file.close();}
}

async function externalFingerprint(path:string,format:Format,budget:ReturnType<typeof scanBudget>,metadataOnly:boolean,canRead:(path:string)=>boolean){
  if(!canRead(path))throw Error('项目配置链接指向私有状态。');
  try{
    const resolved=await realpath(path);
    if(!canRead(resolved))throw Error('项目配置链接指向私有状态。');
    const info=await lstat(resolved,{bigint:true});
    if(!metadataOnly&&info.isFile()&&info.size<=externalHashLimit){
      const hash=await fileDigest(resolved,info,format,budget);
      return {external:'file:'+hash,externalTarget:resolved};
    }
    return {external:JSON.stringify([info.isDirectory()?'directory':info.isFile()?(metadataOnly?'file metadata':'large file'):'special',signature(info)]),externalTarget:resolved};
  }catch(error){
    const code=(error as NodeJS.ErrnoException).code;
    if(code!=='ENOENT'&&code!=='ENOTDIR')throw error;
    return {external:'unavailable:'+code,externalTarget:path};
  }
}

function excludedPath(path:string,cwd:string,excluded:readonly string[]){
  return excluded.some(location=>inside(location,path)&&(!inside(location,cwd)||!inside(cwd,path)));
}

function normalizedExclusions(excluded:readonly string[]){
  return [...new Set(excluded.map(path=>resolve(path)))].sort();
}

async function discoverInstructions(root:string,cwd:string,excluded:readonly string[],budget:ReturnType<typeof scanBudget>){
  const pending=[cwd],found:string[]=[];
  let directories=0,entries=0;
  while(pending.length){
    budget();
    const directory=pending.pop()!;
    const category=portable(relative(cwd,directory)).split('/')[0]||'项目根目录';
    if(++directories>maxDirectories)throw new ScanLimit('后代指令扫描超过 '+maxDirectories+' 个目录（'+category+'）。');
    const before=await optionalStat(directory);
    if(!before?.isDirectory()||await realpath(directory)!==directory)throw Error('后代指令目录在扫描期间已变化。');
    const children=await opendir(directory);
    for await(const child of children){
      budget();
      if(child.name==='.git'||child.isDirectory()&&excludedDiscoveryDirectories.has(child.name))continue;
      if(++entries>maxDiscoveryEntries)throw new ScanLimit('后代指令扫描超过 '+maxDiscoveryEntries+' 个条目（'+category+'）。');
      const path=join(directory,child.name);
      if(excludedPath(path,cwd,excluded))continue;
      if(child.isDirectory())pending.push(path);
      else if(instructionNames.has(child.name))found.push(portable(relative(root,path)));
    }
    const after=await optionalStat(directory);
    if(!after||signature(before)!==signature(after))throw Error('后代指令目录在扫描期间已变化。');
  }
  return found.sort();
}

async function fingerprint(root:string,cwd:string,excluded:readonly string[],format:Format,metadataOnly:boolean):Promise<Scan>{
  const entries:Entry[]=[],seen=new Set<string>(),targets=new Set<string>();
  let issue:string|undefined,incomplete=false;
  const budget=scanBudget();
  const canRead=(path:string)=>!excludedPath(path,cwd,excluded)&&!portable(relative(root,path)).split('/').includes('.git');
  const hitLimit=()=>new ScanLimit('项目配置超过 '+maxFiles+' 个条目。');
  async function visit(name:string){
    budget();
    if(seen.has(name))return;
    if(seen.size>=maxFiles)throw hitLimit();
    seen.add(name);
    const path=join(root,name);
    try{
      if(!canRead(path))return;
      const info=await optionalStat(path);
      if(!info)return;
      if(await realpath(dirname(path))!==dirname(path))throw Error('重定向目录');
      if(info.isSymbolicLink()){
        const target=await readlink(path);
        let dest=resolve(dirname(path),target),kind:NonNullable<Entry[3]>['kind']='external';
        if(inside(root,dest)){
          try{
            dest=await realpath(dest);
            if(inside(root,dest)){
              kind='internal';
              const relativeTarget=portable(relative(root,dest));
              if(!relativeTarget||!canRead(dest)){
                incomplete=true;issue??='项目配置链接目标超出可扫描范围：'+name;
              }else if(instructionNames.has(basename(name))&&(await optionalStat(dest))?.isDirectory()){
                incomplete=true;issue??='指令文件链接指向目录：'+name;
              }else{
                targets.add(relativeTarget);await visit(relativeTarget);
              }
            }
          }catch(error){
            if(error instanceof ScanLimit)throw error;
            if(['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code??''))kind='broken';
            else{incomplete=true;issue??='无法解析项目配置链接：'+name;}
          }
        }
        if(kind==='external')issue??='存在指向项目之外的配置链接：'+name;
        const metadata=kind==='external'?await externalFingerprint(dest,format,budget,metadataOnly,canRead):undefined;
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
        const hash=await fileDigest(path,info,format,budget);
        entries.push([name,process.platform!=='win32'&&Boolean(info.mode&0o100n),hash,{size}]);
      }else throw Error('不支持的文件类型');
    }catch(error){
      if(error instanceof ScanLimit)throw error;
      incomplete=true;
      issue??='无法读取项目配置：'+name;
    }
  }
  try{
    for(const name of configPaths(root,cwd))await visit(name);
    for(const name of await discoverInstructions(root,cwd,excluded,budget))await visit(name);
  }catch(error){
    issue=error instanceof Error?error.message:'无法扫描后代指令。';
    incomplete=true;
  }
  entries.sort(([a],[b])=>a<b?-1:a>b?1:0);
  return {entries,issue,incomplete,targets:[...targets]};
}

function encode({entries,issue,incomplete}:Scan){
  return JSON.stringify({scope,entries,...(issue?{issue}:{}),...(incomplete?{incomplete:true}:{})});
}
function withinScanDeadline<T>(run:Promise<T>,fallback:T,timeout=maxScanMs){
  let timer:NodeJS.Timeout|undefined;
  const overdue=new Promise<T>(resolve=>{
    timer=setTimeout(()=>resolve(fallback),timeout);
    timer.unref();
  });
  return Promise.race([run,overdue]).finally(()=>clearTimeout(timer));
}
const scanTimedOut={entries:[],targets:[],issue:'项目配置扫描超过时间上限。',incomplete:true};
const scans=new Map<string,Promise<Scan>>();
function sharedScan(root:string,cwd:string,format:Format,excluded:readonly string[],metadataOnly=false){
  const key=JSON.stringify([root,cwd,format,excluded,metadataOnly]);
  let scan=scans.get(key);
  if(!scan){
    const operation=fingerprint(root,cwd,excluded,format,metadataOnly).finally(()=>{scans.delete(key);});
    scan=withinScanDeadline(operation,scanTimedOut);
    scans.set(key,scan);
  }
  return scan;
}
const snapshots=new Map<string,Promise<string>>();
export function snapshotProjectConfig(workspace:string,excluded:readonly string[]=[],metadataOnly=false){
  const paths=normalizedExclusions(excluded),key=JSON.stringify([workspace,paths,metadataOnly]);
  let snapshot=snapshots.get(key);
  if(!snapshot){
    const operation=realpath(workspace).then(async cwd=>encode(await sharedScan(await sharedConfigRoot(cwd),cwd,'sha256',paths,metadataOnly)))
      .catch(()=>JSON.stringify({entries:[],issue:'无法检查项目配置根目录。',incomplete:true}))
      .finally(()=>{snapshots.delete(key);});
    snapshot=withinScanDeadline(operation,encode(scanTimedOut));
    snapshots.set(key,snapshot);
  }
  return snapshot;
}
export function configSnapshotIncomplete(snapshot:string|null|undefined){
  if(!snapshot||snapshot==='null')return true;
  if(snapshot===restrictedProjectConfig)return false;
  const value=snapshot.startsWith(explicitTrust)?snapshot.slice(explicitTrust.length):snapshot;
  return JSON.parse(value)?.incomplete===true;
}
export function hasProjectConfigScope(snapshot:string|null|undefined){
  if(!snapshot||snapshot===restrictedProjectConfig)return false;
  const value=snapshot.startsWith(explicitTrust)?snapshot.slice(explicitTrust.length):snapshot;
  return JSON.parse(value)?.scope===scope;
}
export const legacyProjectConfigIssue='旧项目配置快照未覆盖后代指令，请查看并确认当前配置。';

export function configSnapshotIssue(snapshot:string|null|undefined){
  if(!snapshot)return '无法读取项目配置快照。';
  if(snapshot===restrictedProjectConfig||snapshot.startsWith(explicitTrust))return undefined;
  const parsed=JSON.parse(snapshot);
  return Array.isArray(parsed)||Array.isArray(parsed?.entries)?parsed?.issue:parsed?.issue??'无法读取项目配置快照。';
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
  return createHash('sha256').update(JSON.stringify([hasProjectConfigScope(snapshot),configSnapshotIssue(snapshot),configSnapshotIncomplete(snapshot),
    [...configEntries(snapshot).values()].map(configEntryIdentity)])).digest('hex');
}
export function sharedProjectConfigMatches(current:string|null,initial:string|null|undefined,allowIssue=false){
  if(!hasProjectConfigScope(initial)||configSnapshotIncomplete(current))return false;
  if(initial?.startsWith(explicitTrust))return configRevision(current)===configRevision(initial.slice(explicitTrust.length));
  return (allowIssue||!configSnapshotIssue(current))&&configRevision(current)===configRevision(initial??'[]');
}

async function snapshotSubproject(workspace:string,cwd:string,excluded:readonly string[],metadataOnly:boolean){
  return encode(await sharedScan(await sharedConfigRoot(await realpath(workspace)),await realpath(cwd),'sha256',normalizedExclusions(excluded),metadataOnly));
}

export async function projectConfigStatus(cwd:string,base:string|null|undefined,initial:string|null|undefined,workspace:string,allowIssue=false,
  sharedSnapshot?:string,excluded:readonly string[]=[],metadataOnly=false){
  const deadline=performance.now()+maxScanMs;
  const remaining=()=>{
    const ms=Math.floor(deadline-performance.now());
    if(ms<=0)throw new ScanLimit(scanTimedOut.issue);
    return ms;
  };
  const operation=async()=>{
    if(!base){
      const current=sharedSnapshot??(cwd===workspace?await snapshotProjectConfig(workspace,excluded,metadataOnly):
        await snapshotSubproject(workspace,cwd,excluded,metadataOnly));
      const legacy=initial&&initial!==restrictedProjectConfig&&!hasProjectConfigScope(initial);
      return {matches:sharedProjectConfigMatches(current,initial,allowIssue),paths:configChanges(initial,current).map(item=>item.path),
        issue:configSnapshotIssue(current)??(legacy?legacyProjectConfigIssue:undefined),
        externalTargets:externalTargets(configEntries(current).values()),incomplete:configSnapshotIncomplete(current)};
    }
    if(!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base))throw Error('Invalid config baseline');
    cwd=await realpath(cwd);
    const root=await realpath((await git(cwd,['rev-parse','--show-toplevel'],undefined,undefined,remaining())).trim());
    const paths=configPaths(root,cwd);
    const skip=normalizedExclusions(excluded);
    const scan=await withinScanDeadline(sharedScan(root,cwd,base.length===40?'sha1':'sha256',skip,metadataOnly),scanTimedOut,remaining());
    const result={matches:false,paths:[] as string[],issue:scan.issue,externalTargets:externalTargets(scan.entries),incomplete:scan.incomplete};
    if(scan.incomplete)return result;
    const prefix=portable(relative(root,cwd));
    let baseline:string;
    try{
      baseline=await git(cwd,['--literal-pathspecs','ls-tree','-rz','--full-tree',base,...(prefix?['--',prefix]:[])],
        maxGitTreeBytes,undefined,remaining());
    }catch{return {...result,incomplete:true,issue:'无法在扫描预算内读取 Git 指令基线。'};}
    const lines=baseline.split('\0').filter(Boolean);
    if(lines.length>maxDiscoveryEntries)return {...result,incomplete:true,issue:'Git 指令基线超过 '+maxDiscoveryEntries+' 个条目。'};
    const descendants=lines.filter(line=>{
      const name=line.slice(line.indexOf('\t')+1);
      return instructionNames.has(basename(name))&&!portable(relative(cwd,dirname(join(root,name)))).split('/').some(part=>excludedDiscoveryDirectories.has(part))&&!excludedPath(join(root,name),cwd,skip);
    });
    if(descendants.length>maxFiles)return {...result,incomplete:true,issue:'Git 指令基线超过 '+maxFiles+' 个指令文件。'};
    const remainingBytes=maxGitTreeBytes-Buffer.byteLength(baseline);
    let ancestors:string;
    try{
      if(remainingBytes<=0)throw new ScanLimit('Git 指令基线超过大小上限。');
      ancestors=await git(cwd,['--literal-pathspecs','ls-tree','-rz','--full-tree',base,'--',...new Set([...paths,...scan.targets])],
        remainingBytes,undefined,remaining());
    }catch{return {...result,incomplete:true,issue:'无法在扫描预算内读取 Git 配置基线。'};}
    const expected=[...new Set([...ancestors.split('\0').filter(Boolean),...descendants])].map(line=>{
      const tab=line.indexOf('\t'),name=line.slice(tab+1);
      const [mode,type,hash]=line.slice(0,tab).split(' ');
      if(type!=='blob'||!['100644','100755','120000'].includes(mode))throw Error('Unsupported baseline config');
      return [name,mode==='120000'?'link':process.platform!=='win32'&&mode==='100755',hash];
    }).filter(([name])=>!excludedPath(join(root,String(name)),cwd,skip))
      .sort(([a],[b])=>String(a)<String(b)?-1:String(a)>String(b)?1:0);
    if(expected.length>maxFiles)return {...result,incomplete:true,issue:'Git 配置基线超过 '+maxFiles+' 个条目。'};
    const before=new Map(expected.map(entry=>[String(entry[0]),JSON.stringify(entry)]));
    const after=new Map(scan.entries.map(entry=>[entry[0],JSON.stringify(entry.slice(0,3))]));
    const changed=[...new Set([...before.keys(),...after.keys()])].filter(name=>before.get(name)!==after.get(name)).sort();
    remaining();
    return {...result,matches:!scan.issue&&!changed.length,paths:changed};
  };
  const failed={matches:false,paths:[],incomplete:true,externalTargets:[]};
  return withinScanDeadline(operation().catch((error:unknown)=>({...failed,
    issue:error instanceof ScanLimit?error.message:'无法检查执行目录的项目配置。'})),{...failed,issue:scanTimedOut.issue});
}

/** Only preview entries selected by a fresh review. Links never yield preview text. */
export async function projectConfigPreview(workspace:string,entry:Entry|null,excluded:readonly string[],allowBaseline=false){
  if(!entry||entry[1]==='link')return;
  const [name,,digest]=entry;
  const operation=async()=>{
    const cwd=await realpath(workspace);
    const root=await sharedConfigRoot(cwd);
    const path=resolve(root,name);
    if(!inside(root,path)||excludedPath(path,cwd,excluded)||name.split('/').includes('.git'))return;
    const format=digest.length===40?'sha1':'sha256';
    const info=await optionalStat(path);
    if(info?.isFile()&&info.size<=previewLimit&&await realpath(path)===path){
      const content=Buffer.alloc(Number(info.size));
      if(await fileDigest(path,info,format,scanBudget(),content)===digest&&await realpath(path)===path&&!content.includes(0))
        return new TextDecoder('utf-8',{fatal:true}).decode(content);
    }
    if(allowBaseline){
      const text=await git(root,['show','HEAD:'+name],previewLimit,undefined,maxScanMs);
      if(!text.includes('\0')&&hashBlob(format,Buffer.from(text))===digest)return text;
    }
  };
  return withinScanDeadline(operation().catch(()=>undefined),undefined);
}

export async function projectConfigMatches(...args:Parameters<typeof projectConfigStatus>){
  return (await projectConfigStatus(...args)).matches;
}
