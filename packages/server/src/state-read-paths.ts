import { opendirSync } from 'node:fs';
import { join } from 'node:path';
import { containsPath } from './member-isolation.js';

const maxEntries=512;

export function stateReadPaths(stateDirectory:string,checkout:string,privatePaths:string[],ownTurn?:string):string[]{
  const allowed=ownTurn?[checkout,ownTurn]:[checkout];
  const denied=new Set<string>();
  let scanned=0;
  function collect(root:string){
    if(allowed.includes(root))return;
    if(!allowed.some(path=>containsPath(root,path))){
      denied.add(root);
      return;
    }
    try{
      const directory=opendirSync(root);
      try{
        for(let entry=directory.readSync();entry;entry=directory.readSync()){
          if(++scanned>maxEntries)throw Error('Claude Code 无法在原生规则上限内保护 Knotu 状态目录。请启用外层隔离。');
          collect(join(root,entry.name));
        }
      }finally{directory.closeSync();}
    }catch(error){
      if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
    }
  }
  for(const path of [stateDirectory,...privatePaths])collect(path);
  return [...denied];
}
