import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import type { ProcessIdentity } from './execution-runner.js';

export function localRunnerId(workspace:string){
  let machine=hostname();
  if(process.platform==='linux'){
    try{machine=readFileSync('/etc/machine-id','utf8').trim()||machine;}catch{ /* Host name fallback. */ }
  }
  return 'host-'+createHash('sha256').update(JSON.stringify([machine,process.platform,process.getuid?.()??null,workspace])).digest('hex');
}
export function ownedProcess(identity:ProcessIdentity,runnerId:string){
  return identity.runnerId===runnerId&&typeof identity.epoch==='string'&&identity.epoch.length>0&&identity.platform===process.platform;
}
