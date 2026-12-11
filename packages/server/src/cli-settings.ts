import type { Cli } from '@knotu/core';
import { cliIds, resolveCommand } from './runner.js';
import { HttpError, Store } from './store.js';

export class CliSettings {
  constructor(private store:Store, private workspace:string) {}

  get enabled():Cli[]{
    const overrides=new Map(this.store.db.prepare('SELECT cli,enabled FROM enabled_clis').all()
      .map(row=>[row.cli,Boolean(row.enabled)]));
    const remember=this.store.db.prepare('INSERT OR IGNORE INTO enabled_clis(cli,enabled) VALUES(?,1)');
    return cliIds.filter(cli=>{
      if(overrides.has(cli))return overrides.get(cli);
      if(!resolveCommand(cli,this.workspace))return false;
      remember.run(cli);
      return true;
    });
  }

  set(cli:Cli,enabled:boolean){
    this.store.db.prepare('INSERT INTO enabled_clis(cli,enabled) VALUES(?,?) ON CONFLICT(cli) DO UPDATE SET enabled=excluded.enabled')
      .run(cli,Number(enabled));
  }

  assertEnabled(cli:Cli){
    if(!this.enabled.includes(cli))throw new HttpError(422,'CLI 已停用（'+cli+'）。');
  }
}
