import { runProtocolDiagnostic, turnAddress } from '../runner-channel.js';
import { pendingDeep } from '../environment-deep.js';
import type { DeepResult } from '../environment-deep.js';
import { randomUUID } from 'node:crypto';
import type { Cli } from '@weave/core';
import { cliIds } from '../runner.js';
import { HttpError } from '../store.js';
import type { EngineRuntime } from './runtime.js';

export class Diagnostics {
  constructor(private readonly ctx: Pick<EngineRuntime,
    | 'active' | 'clis' | 'crashing' | 'managementSecrets' | 'maxCli' | 'runner' | 'store' | 'track'
    | 'usage'
  >) {}

  deepResults(){
    return Object.fromEntries(this.ctx.store.db.prepare('SELECT cli,result FROM environment_deep').all()
      .map(row=>[String(row.cli),JSON.parse(String(row.result)) as DeepResult]));
  }

  startDeep(cli:Cli,onFinish?:(result:DeepResult)=>void){
    this.ctx.clis.assertEnabled(cli);
    const key='deep:'+cli;
    if(this.ctx.active.has(key))throw new HttpError(409,'此 CLI 的深度检测正在进行。');
    if(this.ctx.active.size>=this.ctx.maxCli)throw new HttpError(409,'CLI 槽位已满，请等当前回合结束。');
    if(!this.ctx.runner.available(cli))throw new HttpError(422,'没有找到该 CLI，请先安装。');
    if(this.ctx.store.db.prepare('SELECT process_json FROM environment_deep WHERE cli=?').get(cli)?.process_json)
      throw new HttpError(409,'上次检测进程未能确认退出，清理后重启 Weave。');
    const initial=pendingDeep(cli);
    const save=(result:DeepResult)=>{
      if(this.ctx.crashing)return;
      this.ctx.store.db.prepare('INSERT INTO environment_deep(cli,result) VALUES(?,?) ON CONFLICT(cli) DO UPDATE SET result=excluded.result')
        .run(cli,JSON.stringify(result));
      if(result.status!=='running')onFinish?.(result);
    };
    save(initial);
    const usageId=randomUUID();
    let usageIndex=0, nativeSession:string|undefined;
    this.ctx.track(key,signal=>runProtocolDiagnostic(this.ctx.runner,turnAddress(1,this.ctx.runner.remote?.id),{cli,secrets:this.ctx.managementSecrets(),signal,update:save,
      onProcess:identity=>{this.ctx.store.db.prepare('UPDATE environment_deep SET process_json=? WHERE cli=?').run(JSON.stringify(identity),cli);},
      onCleanup:clean=>{if(clean&&!this.ctx.crashing)this.ctx.store.db.prepare('UPDATE environment_deep SET process_json=NULL WHERE cli=?').run(cli);},
      observe:event=>{
        if(event.kind==='session')nativeSession=event.cliSessionId;
        if(event.kind==='usage')this.ctx.usage.record({id:usageId+':'+usageIndex++,cli,scope:'native-default',
          session:nativeSession,resumed:false,source:'deep'},event);
      },
    }),()=>{
      initial.status='failed';
      initial.stages[0].status='fail';
      initial.stages[0].summary='未能完成深度检测，请检查本机 CLI 和状态目录。';
      save(initial);
    });
    return initial;
  }

  async waitDeep(cli:Cli){
    await this.ctx.active.get('deep:'+cli)?.done;
    return this.deepResults()[cli];
  }

  async detected() {
    const enabled=this.ctx.clis.enabled;
    const tools = await Promise.all(cliIds.map(async id => [id, enabled.includes(id)&&this.ctx.runner.available(id)] as const));
    return Object.fromEntries(tools);
  }
}
