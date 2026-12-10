import { spawnSync } from 'node:child_process';
import { constants, accessSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

export const memberSlots=100;
export const slotName=(slot:number)=>'slot-'+String(slot).padStart(3,'0');
export const memberIsolationIssue='可写团队需要支持 mount namespace 的 Linux Bubblewrap，以隔离成员目录。';

let cached:{path:string|undefined; command:string|undefined}|undefined;
export function memberIsolationCommand(){
  if(process.platform!=='linux')return;
  const path=process.env.PATH;
  if(cached?.path===path&&cached)return cached.command;
  const candidates=(path??'').split(delimiter).filter(isAbsolute).map(dir=>join(dir,'bwrap'));
  const command=candidates.find(candidate=>{
    try{
      accessSync(candidate,constants.X_OK);
      if(!statSync(candidate).isFile())return false;
      const test=spawnSync(candidate,['--ro-bind','/','/','--dev','/dev','--unshare-pid','--proc','/proc','--','/bin/echo','weave-member-namespace'],
        {encoding:'utf8',timeout:2000,maxBuffer:4096});
      return test.status===0&&test.stdout.trim()==='weave-member-namespace';
    }
    catch{return false;}
  });
  cached={path,command};
  return command;
}

const namespace=(command:string,readOnlyRoots:string[])=>[command,'--die-with-parent','--unshare-pid','--bind','/','/',
  '--dev','/dev','--proc','/proc',...readOnlyRoots.flatMap(path=>['--ro-bind',path,path])];

export function isolateRepository(command:string,cwd:string,readOnlyRoots:string[]){
  return [...namespace(command,readOnlyRoots),'--chdir',cwd,'--'];
}

export function isolateMember(command:string, root:string, checkout:string|undefined, cwd:string,
  blocked:string[], turnRoot:string, ownTurn:string|undefined,readOnlyRoots:string[],readOnly:boolean){
  mkdirSync(root,{recursive:true,mode:0o700});
  const mounts=[...namespace(command,readOnlyRoots),'--tmpfs',root];
  if(checkout)mounts.push(readOnly?'--ro-bind':'--bind',checkout,checkout);
  if(existsSync(turnRoot)){
    mounts.push('--tmpfs',turnRoot);
    if(ownTurn)mounts.push('--bind',ownTurn,ownTurn);
  }
  for(const path of new Set(blocked)){
    if(!existsSync(path))continue;
    if(statSync(path).isDirectory())mounts.push('--tmpfs',path);
    else mounts.push('--ro-bind','/dev/null',path);
  }
  return [...mounts,'--chdir',cwd,'--'];
}
