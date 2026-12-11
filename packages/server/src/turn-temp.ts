import { constants } from 'node:fs';
import { lstat, mkdtemp, open, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const prefix='knotu-step-';
const marker='.owner.json';
const oldDirectoryAge=24*60*60*1000;
type Lease={parent:number;child?:number};

export async function createTurnTemp(){
  const path=await mkdtemp(join(tmpdir(),prefix));
  try{await writeFile(join(path,marker),JSON.stringify({parent:process.pid}),{mode:0o600,flag:'wx'});}
  catch(error){await rm(path,{recursive:true,force:true});throw error;}
  return path;
}

export async function registerTurnTempChild(path:string,child:number){
  const file=await open(join(path,marker),constants.O_WRONLY|constants.O_TRUNC|(constants.O_NOFOLLOW??0));
  try{await file.writeFile(JSON.stringify({parent:process.pid,child}));}
  finally{await file.close();}
}

function active(pid:number,group=false){
  if(!Number.isSafeInteger(pid)||pid<=0)return true;
  try{process.kill(group?-pid:pid,0);return true;}
  catch(error){return (error as NodeJS.ErrnoException).code!=='ESRCH';}
}

async function readLease(path:string,uid:number):Promise<Lease|undefined>{
  const file=await open(join(path,marker),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const info=await file.stat();
    if(!info.isFile()||info.uid!==uid||info.size>128)return;
    const value=JSON.parse(await file.readFile('utf8'));
    return value&&typeof value==='object'&&Number.isSafeInteger(value.parent)&&
      (value.child===undefined||Number.isSafeInteger(value.child))?value:undefined;
  }finally{await file.close();}
}

export async function cleanOrphanTurnTemps(root=tmpdir(),now=Date.now()){
  const uid=process.getuid?.();
  if(uid===undefined)return;
  for(const entry of await readdir(root,{withFileTypes:true}).catch(()=>[])){
    if(!/^knotu-step-[A-Za-z0-9]{6}$/.test(entry.name)||!entry.isDirectory())continue;
    const path=join(root,entry.name);
    try{
      const info=await lstat(path);
      if(!info.isDirectory()||info.uid!==uid||(info.mode&0o077)!==0)continue;
      let orphan=false;
      try{
        const lease=await readLease(path,uid);
        orphan=Boolean(lease&&!active(lease.parent)&&(!lease.child||!active(lease.child)&&!active(lease.child,true)));
      }catch(error){
        // Before registration was introduced, only clean old private directories.
        if((error as NodeJS.ErrnoException).code==='ENOENT')orphan=now-info.mtimeMs>=oldDirectoryAge;
      }
      if(!orphan)continue;
      const again=await lstat(path);
      if(again.dev===info.dev&&again.ino===info.ino&&again.uid===uid)
        await rm(path,{recursive:true,force:true});
    }catch{/* Another process may have already cleaned the directory. */}
  }
}
