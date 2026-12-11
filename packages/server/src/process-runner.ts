import { RunnerDiagnostics } from './runner-diagnostics.js';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { Cli, KnotuEvent } from '@knotu/core';
import type { DeepTurn, ExecutionRunner, ProcessIdentity, RunnerTurn, TurnToolAccess } from './execution-runner.js';
import { LocalExecutionRunner } from './local-runner.js';
import type { LocalExecutionRunnerOptions } from './local-runner.js';
import type { RemoteRunner, RemoteTurnGrant, RunnerObservers } from './runner-channel.js';
import { terminationError } from './runner-channel.js';
import { frameOwner, decodeRunnerFrame, wire, RunnerSequence, runnerVersion } from './runner-protocol.js';
import type { CredentialRef, RunnerEvent, TurnEnvelope } from './runner-protocol.js';
import { localRunnerId, ownedProcess } from './runner-owner.js';
import { runnerCapabilities, runnerCredits, runnerEnvironment, StdioLink } from './runner-stdio.js';
import type { StdioRecord } from './runner-stdio.js';

export type RunnerStartup={
  workspace:string;worktreeRoot:string;turnFilesRoot:string;providerDirectory:string;
  timeoutOverride?:number;idleTimeoutMs:number;turnTimeoutMs:number;
};
type ToolOptions=Parameters<ExecutionRunner['openTools']>[2];
type RegisteredTool={offers:Parameters<ExecutionRunner['openTools']>[1]; options:ToolOptions};
type Connected={
  child:ChildProcessWithoutNullStreams;link:StdioLink;hello:PromiseWithResolvers<void>;epoch?:string;
  resolveStops:Map<string,(clean:boolean)=>void>;active?:ActiveTurn;
};

class ActiveTurn {
  readonly events:KnotuEvent[]=[];
  readonly settled=Promise.withResolvers<void>();
  readonly order:RunnerSequence;
  terminal=false;
  process?:ProcessIdentity;
  cleanupReceived=false;
  error?:Error;
  private wake?:()=>void;
  constructor(readonly envelope:TurnEnvelope,readonly grant:RemoteTurnGrant|undefined,
    readonly observers:RunnerObservers,readonly signal:AbortSignal){
    this.order=new RunnerSequence(envelope);
  }
  envelopeAddress(){
    const {version,runnerId,turnId,attempt}=this.envelope;
    return {version,runnerId,turnId,attempt};
  }
  append(event:KnotuEvent){
    if(this.events.length>=runnerCredits)throw Error('Runner 输出超过信用窗口。');
    this.events.push(event);this.wake?.();
  }
  finish(error?:Error){
    if(this.terminal)return;
    this.error=error;this.terminal=true;this.wake?.();this.settled.resolve();
  }
  changed(){return new Promise<void>(resolve=>{this.wake=resolve;});}
}

function processEntry(){
  const url=new URL('./runner-child.js',import.meta.url);
  return fileURLToPath(import.meta.url.endsWith('.ts')?new URL('../dist/runner-child.js',url):url);
}

export class ProcessExecutionRunner extends LocalExecutionRunner implements RemoteRunner {
  readonly remote=this;
  readonly id:string;
  private readonly startup:RunnerStartup;
  private readonly env:NodeJS.ProcessEnv;
  private readonly diagnostics:RunnerDiagnostics;
  private readonly remoteTools=new Map<string,RegisteredTool>();
  private live?:Connected;
  private draining?:Promise<void>;
  private closing=false;
  constructor(options:LocalExecutionRunnerOptions,private readonly blocked:()=>boolean,extraEnv:readonly string[]=[]){
    super(options);
    const {workspace,worktreeRoot,providerDirectory,turnFiles,timeoutOverride,idleTimeoutMs,turnTimeoutMs}=options;
    this.startup={workspace,worktreeRoot,providerDirectory,turnFilesRoot:turnFiles.root,timeoutOverride,idleTimeoutMs,turnTimeoutMs};
    this.id=localRunnerId(workspace);
    this.env=runnerEnvironment(process.env,extraEnv);
    const requested=new Set(extraEnv.map(name=>name.toUpperCase()));
    const secrets=Object.entries(this.env).flatMap(([name,value])=>value&&
      (requested.has(name.toUpperCase())||/^(?:HTTP|HTTPS|ALL)_PROXY$/i.test(name))?[value]:[]);
    this.diagnostics=new RunnerDiagnostics(worktreeRoot+'.runner.stderr.log',secrets);
    this.currentProtectedPaths=options.protectedPaths;
  }

  /** Exposed as an instance status, not a control endpoint. */
  get childPid(){return this.live?.child.pid;}
  private readonly currentProtectedPaths:()=>string[];

  override runTurn(_cli:Cli,_turn:RunnerTurn):AsyncIterable<KnotuEvent>{throw Error('Runner 回合必须使用 stdio 契约。');}
  override async runDeepTurn(_turn:DeepTurn){throw Error('Runner 诊断必须使用 stdio 契约。');}

  override openTools(_directory:string,offers:RegisteredTool['offers'],options:ToolOptions):TurnToolAccess{
    const id=randomUUID();
    this.remoteTools.set(id,{offers,options});
    return {id,close:()=>{this.remoteTools.delete(id);},fallbackExample:()=>{throw Error('工具命令由 Runner 渲染。');}};
  }

  async connect(){
    if(this.closing)throw Error('Runner 已关闭。');
    await this.draining;
    if(this.closing)throw Error('Runner 已关闭。');
    if(this.live){await this.live.hello.promise;return this.live;}
    const child=spawn(process.execPath,[processEntry()],{stdio:['pipe','pipe','pipe'],env:this.env,windowsHide:true});
    child.stderr.on('data',(chunk:Buffer)=>this.diagnostics.write(chunk));
    const hello=Promise.withResolvers<void>();
    const peer:Connected={child,hello,resolveStops:new Map(),
      link:new StdioLink(child.stdin,child.stdout,record=>this.receive(peer,record),()=>this.lost(peer))};
    this.live=peer;
    child.once('error',()=>peer.link.close());
    child.once('exit',()=>peer.link.close());
    const timeout=setTimeout(()=>peer.link.close(),6000);
    try{
      peer.link.send({type:'bootstrap',version:runnerVersion,runnerId:this.id,options:this.startup});
      await hello.promise;
      return peer;
    }finally{clearTimeout(timeout);}
  }

  private lost(peer:Connected){
    if(this.live===peer){
      this.live=undefined;
      this.draining=this.waitForExit(peer);
    }
    const error=Error('Runner 控制通道已断开，请检查派发及进程清理状态。');
    peer.hello.reject(error);
    for(const resolve of peer.resolveStops.values())resolve(false);
    peer.resolveStops.clear();
    const turn=peer.active;
    if(turn&&!turn.terminal){
      try{if(turn.process&&!turn.cleanupReceived)turn.observers.onCleanup?.(false);}
      finally{turn.finish(error);}
    }
  }

  private send(peer:Connected,record:StdioRecord){
    try{peer.link.send(record);}
    catch{peer.link.close();}
  }

  private receive(peer:Connected,record:StdioRecord){
    if(record.type==='hello'){
      if(peer.epoch||record.version!==runnerVersion||record.runnerId!==this.id||typeof record.epoch!=='string'||
        !/^[0-9a-f-]{36}$/.test(record.epoch)||JSON.stringify(record.capabilities)!==JSON.stringify(runnerCapabilities))
        throw Error('Runner 握手不兼容。');
      peer.epoch=record.epoch;peer.hello.resolve();return;
    }
    if(!peer.epoch)throw Error('Runner 尚未握手。');
    if(record.type==='stopped'){
      if(typeof record.id!=='string'||typeof record.clean!=='boolean')throw Error('Runner 清理回复无效。');
      const resolve=peer.resolveStops.get(record.id);
      peer.resolveStops.delete(record.id);resolve?.(record.clean);return;
    }
    const turn=peer.active;
    if(!turn||record.turnId!==turn.envelope.turnId)throw Error('Runner 回合归属不匹配。');
    if(record.type==='finish'){
      if(turn.process&&!turn.cleanupReceived)throw Error('Runner 在清理确认前退出。');
      turn.finish(turn.error);return;
    }
    if(record.type==='credentialRequest'){
      const ref=record.ref as CredentialRef;
      if(!turn.grant||turn.envelope.type!=='turn'||ref?.id!==turn.envelope.credential?.id)
        throw Error('Runner 凭据请求无效。');
      const profile=turn.grant.redeem(ref);
      this.send(peer,{type:'credentialGrant',turnId:turn.envelope.turnId,refId:ref.id,profile});
      return;
    }
    if(record.type==='toolUnauthorized'){
      if(turn.envelope.type==='turn')this.remoteTools.get(turn.envelope.toolSet??'')?.options.onUnauthorized();
      return;
    }
    if(record.type!=='frame')throw Error('Runner 回复类型无效。');
    const frame=decodeRunnerFrame(JSON.stringify(record.frame));
    if(frameOwner(frame)!==frameOwner(turn.envelope))throw Error('Runner 协议回合不匹配。');
    if(frame.type==='toolRequest'){
      const tools=turn.envelope.type==='turn'&&this.remoteTools.get(turn.envelope.toolSet??'');
      if(!tools||!tools.offers.some(tool=>tool.name===frame.name)||turn.signal.aborted)throw Error('Runner 工具权限无效。');
      const cleaned=tools.options.scrub(frame.args,'');
      void Promise.resolve().then(()=>tools.options.call(frame.name,cleaned,'',frame.callId)).then(result=>{
        this.send(peer,{type:'frame',turnId:turn.envelope.turnId,
          frame:wire({...turn.envelopeAddress(),type:'toolReply',callId:frame.callId,result:tools.options.scrub(result,'')})});
      }).catch(error=>{
        const detail=tools.options.scrub(error instanceof Error?error.message:'工具请求失败。','');
        this.send(peer,{type:'toolError',turnId:turn.envelope.turnId,callId:frame.callId,message:detail});
      });
      return;
    }
    if(!('seq' in frame))throw Error('Runner 未提供事件序号。');
    if(!turn.order.accept(frame)){
      if(frame.type==='cleanup')this.send(peer,{type:'frame',turnId:turn.envelope.turnId,
        frame:wire({...turn.envelopeAddress(),type:'cleanupAck',cleanupSeq:frame.seq})});
      return;
    }
    this.receiveEvent(peer,turn,frame);
  }

  private receiveEvent(peer:Connected,turn:ActiveTurn,event:RunnerEvent){
    const turnId=turn.envelope.turnId;
    const scope=turn.envelopeAddress();
    switch(event.type){
      case 'event':
        if(turn.observers.observe){
          turn.observers.observe(event.event);
          this.send(peer,{type:'credit',turnId});
        }else turn.append(event.event);
        break;
      case 'prompt': turn.observers.onPrompt?.(event.sections,event.isolated);break;
      case 'planningAnswer': turn.observers.onPlanningAnswer?.(event.text);break;
      case 'diagnosticUpdate': turn.observers.update?.(event.result);break;
      case 'processReady': {
        if(!ownedProcess(event.identity,this.id)||event.identity.epoch!==peer.epoch||turn.process&&!turn.cleanupReceived)
          throw Error('Runner 进程登记归属无效。');
        turn.process=event.identity;turn.cleanupReceived=false;
        // Persist before releasing the child process gate.
        void Promise.resolve().then(()=>turn.observers.onProcess?.(event.identity)).then(()=>{
          if(!turn.signal.aborted&&!turn.terminal)
            this.send(peer,{type:'frame',turnId,frame:wire({...scope,type:'startAck',readySeq:event.seq})});
        }).catch(()=>this.cancel(peer,turn));
        break;
      }
      case 'cleanup':
        if(!turn.process)throw Error('Runner 缺少已登记进程。');
        turn.observers.onCleanup?.(event.clean);
        turn.cleanupReceived=true;
        this.send(peer,{type:'frame',turnId,frame:wire({...scope,type:'cleanupAck',cleanupSeq:event.seq})});
        break;
      case 'terminated': turn.error=terminationError(event.reason,turn.signal);break;
    }
  }

  private cancel(peer:Connected,turn:ActiveTurn){
    this.send(peer,{type:'frame',turnId:turn.envelope.turnId,
      frame:wire({...turn.envelopeAddress(),type:'cancel',timeout:false,message:'编排端已取消此回合。'})});
  }

  private async *transfer(envelope:TurnEnvelope,grant:RemoteTurnGrant|undefined,observers:RunnerObservers,signal:AbortSignal){
    signal.throwIfAborted();
    if(this.blocked())throw Error('存在未确认清理的 Runner 进程，请先检查现场。');
    const peer=await this.connect();
    if(peer.active||envelope.runnerId!==this.id)throw Error('Runner 只允许一个本机回合。');
    const turn=new ActiveTurn(envelope,grant,observers,signal);
    let spool:string|undefined,launched=false;
    const abort=()=>{if(launched&&!turn.terminal)this.cancel(peer,turn);};
    peer.active=turn;
    signal.addEventListener('abort',abort,{once:true});
    try{
      const files=grant?.attachments??[];
      if(files.length){
        spool=join(grant!.paths.turnDirectory!,'runner-transfer');
        await mkdir(spool,{mode:0o700});
        for(const [index,file] of files.entries())await writeFile(join(spool,String(index)),file.content,{flag:'wx',mode:0o600});
      }
      signal.throwIfAborted();
      if(turn.terminal)throw turn.error;
      const paths=grant&&{...grant.paths,tools:undefined};
      const tool=envelope.type==='turn'&&this.remoteTools.get(envelope.toolSet??'');
      launched=true;
      this.send(peer,{type:'execute',envelope,grant:grant&&{
        lease:envelope.type==='turn'?envelope.lease:undefined,paths,runId:grant.runId,
        attachments:files.map(({ref,name,artifact})=>({ref,name,artifact})),tools:tool?tool.offers:undefined,
      },protectedPaths:this.currentProtectedPaths()});
      while(!turn.terminal||turn.events.length){
        const event=turn.events.shift();
        if(event){
          if(!turn.terminal)this.send(peer,{type:'credit',turnId:envelope.turnId});
          yield event;
        }else if(!turn.terminal)await turn.changed();
      }
      if(turn.error)throw turn.error;
    }finally{
      signal.removeEventListener('abort',abort);
      if(launched&&!turn.terminal){
        this.cancel(peer,turn);
        await Promise.race([turn.settled.promise,delay(10000,undefined,{ref:false})]);
        if(!turn.terminal)peer.link.close();
      }
      if(peer.active===turn)peer.active=undefined;
      if(spool&&(!turn.process||turn.cleanupReceived))await rm(spool,{recursive:true,force:true});
    }
  }

  execute(envelope:Extract<TurnEnvelope,{type:'turn'}>,grant:RemoteTurnGrant,observers:RunnerObservers,signal:AbortSignal){
    return this.transfer(envelope,grant,observers,signal);
  }

  async diagnose(envelope:Extract<TurnEnvelope,{type:'diagnostic'}>,observers:RunnerObservers,signal:AbortSignal){
    for await(const event of this.transfer(envelope,undefined,observers,signal))observers.observe?.(event);
  }

  override async stopOrphanProcess(identity:ProcessIdentity){
    if(identity.runnerId===undefined&&identity.epoch===undefined)return super.stopOrphanProcess(identity);
    if(!ownedProcess(identity,this.id))return false;
    try{
      const peer=await this.connect();
      const id=randomUUID();
      const reply=Promise.withResolvers<boolean>();
      peer.resolveStops.set(id,reply.resolve);
      this.send(peer,{type:'stop',id,identity});
      try{return await Promise.race([reply.promise,delay(10000,false,{ref:false})]);}
      finally{peer.resolveStops.delete(id);}
    }catch{return false;}
  }

  private async waitForExit(peer:Connected){
    if(peer.child.exitCode!==null||peer.child.signalCode!==null)return;
    const exited=new Promise<void>(resolve=>peer.child.once('close',()=>resolve()));
    await Promise.race([exited,delay(6000,undefined,{ref:false})]);
    if(peer.child.exitCode===null&&peer.child.signalCode===null&&peer.child.kill('SIGKILL'))await exited;
  }

  async close(){
    this.closing=true;
    this.live?.link.close();
    await this.draining;
  }
}
