import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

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
    if(dirname(path)!==this.root||!/^[a-f0-9-]{36}$/.test(path.slice(this.root.length+1)))return;
    rmSync(path,{recursive:true,force:true});
  }
  sweep() {
    try {
      if (!lstatSync(this.root).isDirectory()) throw Error('回合私有目录无效。');
      for(const entry of readdirSync(this.root))this.remove(join(this.root,entry));
    } catch(error) {
      if(!(error instanceof Error&&'code' in error&&error.code==='ENOENT'))throw error;
    }
  }
}
