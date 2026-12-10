import type { Cli } from '@weave/core';
import { cliIds, resolveCommand } from './runner.js';
import { HttpError, Store } from './store.js';

export class CliSettings {
  constructor(private store:Store, private workspace:string) {}

  get enabled():Cli[]{
    const overrides=new Map(this.store.db.prepare('SELECT cli,enabled FROM enabled_clis').all()
      .map(row=>[row.cli,Boolean(row.enabled)]));
    return cliIds.filter(cli=>overrides.get(cli)??Boolean(resolveCommand(cli,this.workspace)));
  }

  set(cli:Cli,enabled:boolean){
    this.store.db.prepare('INSERT INTO enabled_clis(cli,enabled) VALUES(?,?) ON CONFLICT(cli) DO UPDATE SET enabled=excluded.enabled')
      .run(cli,Number(enabled));
  }

  assertEnabled(cli:Cli){
    if(!this.enabled.includes(cli))throw new HttpError(422,'该节点使用的 CLI 已停用（'+cli+'）。');
  }
}
