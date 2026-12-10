import { execFileSync } from 'node:child_process';
import { gitArgs, gitEnvironment } from '../src/worktrees.js';

export function git(cwd:string,args:string[]){
  const output=execFileSync('git',gitArgs(cwd,args),{
    cwd,env:gitEnvironment(),encoding:'utf8',stdio:['ignore','pipe','pipe'],maxBuffer:4*1024*1024,timeout:30000,windowsHide:true,
  });
  if(args[0]==='init')git(cwd,['config','core.autocrlf','false']);
  return output;
}
export const head=(cwd:string)=>git(cwd,['rev-parse','--verify','HEAD^{commit}']).trim();
