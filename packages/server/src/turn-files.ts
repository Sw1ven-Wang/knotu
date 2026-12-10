import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const turnName=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/** A database holds the workspace lock while this namespace is in use. */
export class TurnFiles {
  readonly root: string;
  constructor(path: string) { this.root = resolve(path); }
  create(): string {
    mkdirSync(this.root, { recursive:true, mode:0o700 });
    if (!lstatSync(this.root).isDirectory()) throw Error('回合私有目录无效。');
    if (process.platform !== 'win32') chmodSync(this.root,0o700);
    const path=join(this.root,randomUUID());
    mkdirSync(path,{mode:0o700});
    return path;
  }
  remove(path: string) {
    if(dirname(path)!==this.root||!turnName.test(path.slice(this.root.length+1)))return;
    rmSync(path,{recursive:true,force:true});
  }
  expired(protectedPaths:Set<string>, before=Date.now()-60*60*1000) {
    try{
      if(!lstatSync(this.root).isDirectory()||realpathSync(this.root)!==this.root)throw Error('回合私有目录无效。');
      return readdirSync(this.root,{withFileTypes:true}).filter(entry=>entry.isDirectory()&&
        turnName.test(entry.name))
        .map(entry=>join(this.root,entry.name))
        .filter(path=>!protectedPaths.has(path)&&lstatSync(path).mtimeMs<before);
    }catch(error){
      if((error as NodeJS.ErrnoException).code==='ENOENT')return [];
      throw error;
    }
  }
  sweep() {
    try {
      if (!lstatSync(this.root).isDirectory()) throw Error('回合私有目录无效。');
      for(const entry of readdirSync(this.root,{withFileTypes:true}))if(entry.isDirectory())this.remove(join(this.root,entry.name));
    } catch(error) {
      if(!(error instanceof Error&&'code' in error&&error.code==='ENOENT'))throw error;
    }
  }
}
