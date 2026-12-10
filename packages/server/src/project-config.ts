import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, opendirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { git } from './worktrees.js';

const locations = [
  '.claude', '.codex', '.gemini', '.agents', '.agent', '.antigravity', '.mcp.json',
  'CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md', 'GEMINI.md',
];
const maxFiles = 1024, maxBytes = 16 * 1024 * 1024;
type Format = 'sha1'|'sha256';
type Entry = [name:string, executable:boolean, hash:string];
const encode = (entries:Entry[])=>JSON.stringify(entries.sort(([a],[b])=>a<b?-1:a>b?1:0));

function configPaths(root:string,cwd:string){
  const paths:string[]=[];
  for(let current=cwd;;current=dirname(current)){
    const part=relative(root,current);
    if(isAbsolute(part)||part==='..'||part.startsWith('..'+sep))throw Error('Invalid config root');
    const prefix=part?part.split(sep).join('/')+'/':'';
    paths.push(...locations.map(name=>prefix+name));
    if(!part)return paths;
  }
}

function sharedConfigRoot(workspace:string){
  for(let current=workspace;;current=dirname(current)){
    if(lstatSync(join(current,'.git'),{throwIfNoEntry:false}))return current;
    if(dirname(current)===current)return workspace;
  }
}

function fingerprint(root:string,paths:string[],format:Format) {
  const entries:Entry[]=[];
  let bytes=0,visited=0;
  function visit(name:string){
    if(++visited>maxFiles)throw Error('Too many project config entries');
    const path=join(root,name);
    const info=lstatSync(path,{throwIfNoEntry:false});
    if(!info)return;
    if(info.isDirectory()){
      if(realpathSync(path)!==path)throw Error('Redirected project config');
      const directory=opendirSync(path);
      try{
        for(let entry=directory.readSync();entry;entry=directory.readSync())visit(name+'/'+entry.name);
      }finally{directory.closeSync();}
      return;
    }
    if(!info.isFile()||bytes+info.size>maxBytes)throw Error('Unsupported project config file');
    const flags=constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const file=openSync(path,flags);
    try{
      const actual=fstatSync(file);
      if(!actual.isFile()||actual.size!==info.size||actual.ino!==info.ino||actual.dev!==info.dev)
        throw Error('Project config changed during inspection');
      const content=Buffer.alloc(actual.size+1);
      const bytesRead=readSync(file,content,0,content.length,0);
      if(bytesRead!==actual.size)throw Error('Project config changed during inspection');
      bytes+=bytesRead;
      const hash=createHash(format).update('blob '+bytesRead+'\0').update(content.subarray(0,bytesRead)).digest('hex');
      entries.push([name,process.platform!=='win32'&&Boolean(actual.mode&0o100),hash]);
    }finally{closeSync(file);}
  }
  for(const name of new Set(paths))visit(name);
  return encode(entries);
}

export function snapshotProjectConfig(workspace:string){
  try{
    const root=sharedConfigRoot(workspace);
    return fingerprint(root,configPaths(root,workspace),'sha256');
  }
  catch{return null;}
}

export async function projectConfigMatches(cwd:string,base:string|null|undefined,initial:string|null|undefined,workspace:string){
  try{
    if(!base){
      const root=sharedConfigRoot(workspace);
      const paths=configPaths(root,cwd);
      return fingerprint(root,paths,'sha256')===(initial??'[]');
    }
    if(!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base))return false;
    const root=realpathSync((await git(cwd,['rev-parse','--show-toplevel'])).trim());
    const paths=configPaths(root,cwd);
    const tree=await git(cwd,['--literal-pathspecs','ls-tree','-rz','--full-tree',base,'--',...paths]);
    const expected:Entry[]=tree.split('\0').filter(Boolean).map(line=>{
      const tab=line.indexOf('\t'), name=line.slice(tab+1);
      const [mode,type,hash]=line.slice(0,tab).split(' ');
      if(type!=='blob'||mode!=='100644'&&mode!=='100755')throw Error('Unsupported baseline config');
      return [name,process.platform!=='win32'&&mode==='100755',hash];
    });
    return fingerprint(root,paths,base.length===40?'sha1':'sha256')===encode(expected);
  }catch{return false;}
}
