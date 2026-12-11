import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { lockWorkspace } from './store.js';

const hash=(value:string)=>createHash('sha256').update(value).digest('hex');

function oldOwner(workspace:string){
  const windows=process.platform==='win32';
  const root=windows?join(process.env.LOCALAPPDATA??join(homedir(),'AppData','Local'),'Weave'):
    join(homedir(),'.local','state','weave');
  const location=join(root,hash(windows?workspace.toLowerCase():workspace)+'.sqlite.owner');
  if(!existsSync(location))return;
  let reader:DatabaseSync|undefined;
  try{
    if(!lstatSync(location).isFile())throw Error('Invalid legacy lock');
    reader=new DatabaseSync(location,{readOnly:true});
    reader.exec('PRAGMA busy_timeout=0; BEGIN;');
    reader.prepare('SELECT count(*) FROM sqlite_schema').get();
    return reader;
  }catch{
    reader?.close();
    throw Error('旧版 Weave 的工作区锁仍被占用或无法检查。请停止旧版服务后重试。');
  }
}

export function lockProject(path:string){
  const workspace=realpathSync(path),uid=process.getuid?.();
  const root=join(userInfo().homedir,'.knotu-project-locks');
  mkdirSync(root,{mode:0o700,recursive:true});
  const directory=lstatSync(root);
  if(!directory.isDirectory()||uid!==undefined&&(directory.uid!==uid||(directory.mode&0o077)!==0))
    throw Error('项目锁目录不是当前用户的私有目录。');
  const info=statSync(workspace,{bigint:true});
  const identity=uid!==undefined&&info.ino!==0n?info.dev+':'+info.ino:workspace.toLowerCase();
  const file=join(root,hash(identity)+'.sqlite');
  if(existsSync(file+'.owner')&&!lstatSync(file+'.owner').isFile())
    throw Error('项目锁文件无效。');
  let release:()=>void;
  try{release=lockWorkspace(file);}
  catch{throw Error('已有 Knotu 服务或离线操作占用此项目。请先停止该服务。');}
  try{
    const reader=oldOwner(workspace);
    return ()=>{try{reader?.close();}finally{release();}};
  }catch(error){release();throw error;}
}
