import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { containsPath } from './member-isolation.js';

function siblings(root:string,allowed:string[]):string[]{
  if(allowed.includes(root))return [];
  if(!allowed.some(path=>containsPath(root,path)))return [root];
  try{return readdirSync(root).flatMap(name=>siblings(join(root,name),allowed));}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}
}
export function stateReadPaths(stateDirectory:string,checkout:string,privatePaths:string[],ownTurn?:string):string[]{
  const allowed=ownTurn?[checkout,ownTurn]:[checkout];
  return [...new Set([stateDirectory,...privatePaths].flatMap(root=>siblings(root,allowed)))];
}
