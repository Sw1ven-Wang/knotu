import { readdirSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

const contains=(root:string,path:string)=>{
  const sub=relative(root,path);
  return sub===''||(!isAbsolute(sub)&&sub!=='..'&&!sub.startsWith('..'+sep));
};
function entries(path:string):string[]{
  try{return readdirSync(path);}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}
}

// Deny siblings of the worktree at every level, leaving the checkout itself readable.
function privateTrees(path:string,checkout:string):string[]{
  if(!contains(path,checkout))return [path];
  if(relative(path,checkout)==='')return [];
  return entries(path).flatMap(name=>privateTrees(join(path,name),checkout));
}

export function stateReadPaths(stateDirectory:string,worktrees:string,checkout:string,privatePaths:string[]):string[]{
  const files=['*.sqlite','*.sqlite-*','*.sqlite.token','*.sqlite.owner*','*.sqlite.secrets','*.turns'];
  const otherRoots=entries(stateDirectory).filter(name=>name.endsWith('.sqlite.work')).map(name=>join(stateDirectory,name));
  const hiddenTrees=new Set([worktrees,...otherRoots].flatMap(root=>privateTrees(root,checkout)));
  const internal=join(worktrees,'blobs');
  if(!contains(internal,checkout))hiddenTrees.add(internal);
  return [...new Set([...privatePaths,...files.map(name=>join(stateDirectory,name)),...hiddenTrees])];
}
