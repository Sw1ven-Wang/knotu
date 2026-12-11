import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { access, lstat, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, isAbsolute, join } from 'node:path';
import type { Data } from '@knotu/core';
import { AgentTools } from './agent-tools.js';
import type { Tool } from './agent-tools.js';
import { redactSecrets } from './cli-environment.js';
import type { ProcessIdentity, TurnToolAccess } from './execution-runner.js';
import { LocalExecutionRunner } from './local-runner.js';
import { containsPath } from './member-isolation.js';
import { stopRemoteProcess } from './process-tree.js';
import type { ProviderConfig } from './providers.js';
import type { FileAttachment, RunnerObservers, RunnerPaths } from './runner-channel.js';
import { executeNativeEnvelope, runnerTermination } from './runner-channel.js';
import { localRunnerId, ownedProcess } from './runner-owner.js';
import { decodeRunnerFrame, frameOwner, runnerVersion, wire } from './runner-protocol.js';
import type { ArtifactRef, CredentialRef, RunnerEvent, TurnAddress, TurnEnvelope } from './runner-protocol.js';
import { runnerCapabilities, runnerCredits, runnerEnvironment, StdioLink } from './runner-stdio.js';
import type { StdioRecord } from './runner-stdio.js';
import { HttpError } from './store.js';
import { TurnFiles } from './turn-files.js';
import type { RunnerStartup } from './process-runner.js';

const epoch=randomUUID();
const tools=new AgentTools();
let backend:LocalExecutionRunner|undefined,options:RunnerStartup|undefined,runnerId:string|undefined;
let protectedPaths:string[]=[];
let active:ChildTurn|undefined,latestTurn:string|undefined;
let shutdown=false;

function bad():never{throw Error('Runner 私有控制消息无效。');}
function object(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=='object'||Array.isArray(value))bad();
  return value as Record<string,unknown>;
}
function textPaths(value:unknown):string[]{
  if(!Array.isArray(value)||value.length>4096||value.some(path=>typeof path!=='string'||!isAbsolute(path)))bad();
  return value;
}
async function readRequest(request:IncomingMessage){
  if(request.headers['content-type']?.split(';')[0]!=='application/json')throw new HttpError(415,'请发送 JSON。');
  const buffers:Buffer[]=[];let size=0;
  for await(const chunk of request.iterator({destroyOnReturn:false})){
    size+=chunk.length;
    if(size>2*1024*1024){request.resume();throw new HttpError(413,'工具请求过大。');}
    buffers.push(chunk);
  }
  try{return object(JSON.parse(Buffer.concat(buffers).toString()));}catch{throw new HttpError(400,'工具请求格式无效。');}
}
const http=createServer((request,response)=>{
  void (async()=>{
    if(request.method!=='POST'||request.url!=='/turn-tools'||request.socket.remoteAddress!=='127.0.0.1'||
      request.headers.host!==tools.origin.slice('http://'.length))throw new HttpError(403,'工具连接无效。');
    return await tools.request(request.headers.authorization,()=>readRequest(request),request.socket.remotePort,request.socket.localPort);
  })().then(value=>{
    response.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});
    response.end(JSON.stringify(value));
  },error=>{
    response.writeHead(error instanceof HttpError?error.status:400,{'Content-Type':'application/json','Cache-Control':'no-store'});
    response.end(JSON.stringify({error:error instanceof HttpError?error.message:active?.scrub(String(error.message??error))??'Runner 工具请求失败。'}));
  });
});
const startupTimer=setTimeout(()=>link.close(),6000);
const link=new StdioLink(process.stdout,process.stdin,receive,()=>{
  shutdown=true;
  clearTimeout(startupTimer);
  http.closeAllConnections();
  http.close();
  active?.cancel('编排端已断开。');
  if(!active)process.exit(0);
});
for(const signal of ['SIGTERM','SIGINT','SIGHUP'] as const)process.once(signal,()=>link.close());

function send(record:StdioRecord){if(!shutdown)link.send(record);}
function denied(){
  return new HttpError(409,'Runner 回合已取消。');
}

async function fixtureGate(name:string,signal:AbortSignal,detail:Data){
  const path=process.env.NODE_ENV==='test'?process.env[name]:undefined;
  if(!path)return;
  if(!process.env.FAKE_CLI_SESSION_ROOT||dirname(path)!==process.env.FAKE_CLI_SESSION_ROOT)bad();
  await writeFile(path+'.waiting',JSON.stringify(detail));
  for(;;){
    signal.throwIfAborted();
    try{await access(path);return;}catch(error){
      if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
    }
    await sleep(12,undefined,{signal});
  }
}

type Payload=RunnerEvent extends infer T? T extends RunnerEvent? Omit<T,keyof TurnAddress|'seq'>:never:never;
class ChildTurn {
  readonly address:TurnAddress;
  readonly controller=new AbortController();
  readonly tools=new Map<string,PromiseWithResolvers<Data>>();
  identity?:ProcessIdentity;
  private seq=0;
  private credits=runnerCredits;
  private creditWait?:()=>void;
  private ready?:{seq:number;ack:PromiseWithResolvers<void>};
  private cleanup?:{seq:number;ack:PromiseWithResolvers<void>};
  private waitingCleanup?:Promise<void>;
  private credential?:{ref:CredentialRef;reply:PromiseWithResolvers<ProviderConfig>};
  private secret='';
  constructor(readonly envelope:TurnEnvelope){
    const {version,runnerId,turnId,attempt}=envelope;
    this.address={version,runnerId,turnId,attempt};
  }
  scrub<T>(data:T):T{return redactSecrets(data,[this.secret]);}
  private frame(payload:Payload){
    return wire({...this.address,seq:++this.seq,...this.scrub(payload)} as RunnerEvent);
  }
  private sendFrame(frame:RunnerEvent){
    send({type:'frame',turnId:this.address.turnId,frame});
  }
  private event(payload:Payload){this.sendFrame(this.frame(payload));}
  async output(event:Parameters<NonNullable<RunnerObservers['observe']>>[0]){
    while(!this.credits&&!this.controller.signal.aborted)await new Promise<void>(resolve=>{this.creditWait=resolve;});
    if(this.controller.signal.aborted)return;
    --this.credits;
    this.event({type:'event',event});
  }
  credit(){
    if(this.credits>=runnerCredits)bad();
    ++this.credits;this.creditWait?.();
  }
  private readonly processReady=async(identity:ProcessIdentity)=>{
    await this.cleanAck();
    this.controller.signal.throwIfAborted();
    if(this.ready)bad();
    this.identity={...identity,runnerId:this.address.runnerId,epoch};
    if(process.env.FAKE_RUNNER_BEFORE_READY)await fixtureGate('FAKE_RUNNER_BEFORE_READY',this.controller.signal,{pid:identity.pid});
    const frame=this.frame({type:'processReady',identity:this.identity});
    this.ready={seq:frame.seq,ack:Promise.withResolvers<void>()};
    this.sendFrame(frame);
    await this.ready.ack.promise;
    this.ready=undefined;
    this.controller.signal.throwIfAborted();
  };
  private readonly cleaned=(clean:boolean)=>{
    if(shutdown||this.cleanup)return;
    const forward=()=>{
      const frame=this.frame({type:'cleanup',clean});
      this.cleanup={seq:frame.seq,ack:Promise.withResolvers<void>()};
      this.sendFrame(frame);
    };
    if(process.env.FAKE_RUNNER_CLEANUP&&!this.waitingCleanup){
      this.waitingCleanup=fixtureGate('FAKE_RUNNER_CLEANUP',this.controller.signal,{clean})
        .catch(()=>{}).then(()=>{if(!shutdown)forward();});
    }else forward();
  };
  readonly observers:RunnerObservers={
    onProcess:this.processReady,onCleanup:this.cleaned,
    onPrompt:(sections,isolated)=>this.event({type:'prompt',sections,isolated}),
    onPlanningAnswer:text=>this.event({type:'planningAnswer',text}),
    update:result=>this.event({type:'diagnosticUpdate',result}),
  };
  async cleanAck(){
    if(this.waitingCleanup){await this.waitingCleanup;this.waitingCleanup=undefined;}
    if(this.cleanup&&!shutdown){
      await this.cleanup.ack.promise;
      this.cleanup=undefined;
    }
  }
  async redeem(ref:CredentialRef){
    this.controller.signal.throwIfAborted();
    if(this.credential||ref.expiresAt<=Date.now()||frameOwner(this.address)!==
      frameOwner({...ref,version:runnerVersion}))bad();
    this.credential={ref,reply:Promise.withResolvers<ProviderConfig>()};
    send({type:'credentialRequest',turnId:this.address.turnId,ref});
    const profile=await this.credential.reply.promise;
    this.credential=undefined;
    this.secret=profile.secret??'';
    return profile;
  }
  credentials(record:StdioRecord){
    const profile=object(record.profile);
    if(!this.credential||record.refId!==this.credential.ref.id||
      !['openai','anthropic'].includes(String(profile.kind))||typeof profile.baseUrl!=='string'||typeof profile.model!=='string'||
      profile.secret!==undefined&&typeof profile.secret!=='string')bad();
    this.credential.reply.resolve(profile as ProviderConfig);
  }
  tool(name:string,args:Record<string,unknown>,callId:string){
    if(this.tools.size>=64||this.tools.has(callId)||this.controller.signal.aborted)throw denied();
    const result=Promise.withResolvers<Data>();
    this.tools.set(callId,result);
    send({type:'frame',turnId:this.address.turnId,frame:wire({...this.address,type:'toolRequest',name,args,callId})});
    return result.promise.finally(()=>this.tools.delete(callId));
  }
  command(record:StdioRecord){
    if(record.type==='toolError'){
      if(typeof record.callId!=='string'||typeof record.message!=='string')bad();
      this.tools.get(record.callId)?.reject(new HttpError(409,record.message));return;
    }
    if(record.type!=='frame')bad();
    const frame=decodeRunnerFrame(JSON.stringify(record.frame));
    if(frameOwner(frame)!==frameOwner(this.address))bad();
    if(frame.type==='cancel'){this.cancel(frame.message);return;}
    if(frame.type==='toolReply'){
      const response=this.tools.get(frame.callId);
      if(response&&process.env.FAKE_RUNNER_TOOL_REPLY)
        void fixtureGate('FAKE_RUNNER_TOOL_REPLY',this.controller.signal,{callId:frame.callId})
          .then(()=>response.resolve(frame.result),()=>response.reject(denied()));
      else response?.resolve(frame.result);
      return;
    }
    if(frame.type==='startAck'){
      if(!this.ready||this.ready.seq!==frame.readySeq)bad();
      this.ready.ack.resolve();return;
    }
    if(frame.type==='cleanupAck'){
      if(!this.cleanup||this.cleanup.seq!==frame.cleanupSeq)bad();
      this.cleanup.ack.resolve();return;
    }
    bad();
  }
  cancel(message:string){
    this.controller.abort(new Error(message));
    this.ready?.ack.reject(denied());
    if(shutdown)this.cleanup?.ack.resolve();
    this.credential?.reply.reject(denied());
    for(const reply of this.tools.values())reply.reject(denied());
    this.creditWait?.();
  }
  terminated(error:unknown){this.event({type:'terminated',reason:runnerTermination(error,this.controller.signal)});}
}

async function bootstrap(record:StdioRecord){
  if(options||record.version!==runnerVersion||record.type!=='bootstrap')bad();
  const supplied=object(record.options);
  textPaths([supplied.workspace,supplied.worktreeRoot,supplied.turnFilesRoot,supplied.providerDirectory]);
  for(const key of ['timeoutOverride','idleTimeoutMs','turnTimeoutMs']){
    if(supplied[key]===undefined&&key==='timeoutOverride')continue;
    if(typeof supplied[key]!=='number'||!Number.isSafeInteger(supplied[key])||supplied[key]<0)bad();
  }
  runnerEnvironment(process.env);
  options=supplied as RunnerStartup;
  runnerId=localRunnerId(options.workspace);
  if(record.runnerId!==runnerId)bad();
  backend=new LocalExecutionRunner({...options,turnFiles:new TurnFiles(options.turnFilesRoot),tools,protectedPaths:()=>protectedPaths});
  await new Promise<void>((resolve,reject)=>{
    http.once('error',reject);
    http.listen(0,'127.0.0.1',resolve);
  });
  tools.origin='http://127.0.0.1:'+(http.address() as {port:number}).port;
  clearTimeout(startupTimer);
  send({type:'hello',version:runnerVersion,runnerId,epoch,capabilities:runnerCapabilities});
}

async function grant(turn:ChildTurn,value:unknown):Promise<{paths:RunnerPaths;runId?:string;attachments:FileAttachment[];tools?:Tool[]}>{
  if(!options||turn.envelope.type!=='turn')bad();
  const supplied=object(value);
  if(JSON.stringify(supplied.lease)!==JSON.stringify(turn.envelope.lease))bad();
  const paths=object(supplied.paths);
  const [cwd]=textPaths([paths.cwd]);
  if(!containsPath(options.workspace,cwd)&&!containsPath(options.worktreeRoot,cwd))bad();
  if(await realpath(cwd)!==cwd)bad();
  if(paths.checkout!==undefined){
    const [checkout]=textPaths([paths.checkout]);
    if(!containsPath(options.worktreeRoot,checkout)||!containsPath(checkout,cwd)||await realpath(checkout)!==checkout)bad();
  }
  const readOnlyRoots=textPaths(paths.readOnlyRoots);
  const externalConfigTargets=paths.externalConfigTargets===undefined?[]:textPaths(paths.externalConfigTargets);
  const [directory]=paths.turnDirectory===undefined?[]:textPaths([paths.turnDirectory]);
  if(directory&&(dirname(directory)!==options.turnFilesRoot||!(await lstat(directory)).isDirectory()||await realpath(directory)!==directory))bad();
  const refs=turn.envelope.artifacts;
  if(!Array.isArray(supplied.attachments)||supplied.attachments.length!==refs.length||refs.length&&!directory)bad();
  const attachments:FileAttachment[]=[];
  if(refs.length){
    const spool=join(directory!,'runner-transfer');
    if(await realpath(spool)!==spool)bad();
    let bytes=0;
    for(const [index,item] of supplied.attachments.entries()){
      const file=object(item),ref=file.ref as ArtifactRef, artifact=object(file.artifact) as Data;
      if(JSON.stringify(ref)!==JSON.stringify(refs[index])||typeof file.name!=='string')bad();
      const source=join(spool,String(index));
      const info=await lstat(source);
      bytes+=info.size;
      if(!info.isFile()||bytes>64*1024*1024)bad();
      attachments.push({ref,artifact,name:file.name,content:await readFile(source)});
    }
    await rm(spool,{recursive:true,force:true});
  }
  if(Boolean(supplied.tools)!==Boolean(turn.envelope.toolSet)||supplied.tools&&
    (!directory||!Array.isArray(supplied.tools)||supplied.tools.length>64))bad();
  return {paths:{cwd,checkout:paths.checkout as string|undefined,readOnlyRoots,externalConfigTargets,turnDirectory:directory},
    runId:supplied.runId as string|undefined,attachments,tools:supplied.tools as Tool[]|undefined};
}

async function execute(turn:ChildTurn,data:unknown){
  let access:TurnToolAccess|undefined;
  try{
    if(!backend)bad();
    if(turn.envelope.type==='diagnostic'){
      await backend.runDeepTurn({cli:turn.envelope.cli,secrets:[],signal:turn.controller.signal,
        ...turn.observers,update:turn.observers.update!,onProcess:turn.observers.onProcess!,onCleanup:turn.observers.onCleanup!,
        observe:event=>turn.output(event)});
    }else{
      const resources=await grant(turn,data);
      if(resources.tools){
        access=backend.openTools(resources.paths.turnDirectory!,resources.tools,{
          address:turn.address,process:()=>turn.identity,
          scrub:(data,token)=>turn.scrub(redactSecrets(data,[token])),
          call:(name,args,_token,callId)=>turn.tool(name,args,callId),
          onUnauthorized:()=>send({type:'toolUnauthorized',turnId:turn.address.turnId}),
        });
        resources.paths.tools=access;
      }
      for await(const event of executeNativeEnvelope(backend,turn.envelope,
        {...resources,redeem:ref=>turn.redeem(ref)},turn.observers,turn.controller.signal))await turn.output(event);
    }
  }catch(error){turn.terminated(error);}
  finally{
    access?.close();
    await turn.cleanAck();
    latestTurn=turn.address.turnId;
    active=undefined;
    if(shutdown)process.exit(0);
    send({type:'finish',turnId:turn.address.turnId});
  }
}

function receive(record:StdioRecord){
  if(record.type==='bootstrap'){void bootstrap(record).catch(()=>link.close());return;}
  if(!backend||!runnerId||!tools.origin)bad();
  if(record.type==='stop'){
    if(typeof record.id!=='string')bad();
    const identity=record.identity as ProcessIdentity;
    void (async()=>{
      const clean=Boolean(identity&&ownedProcess(identity,runnerId!)&&await stopRemoteProcess(identity));
      send({type:'stopped',id:record.id,clean});
    })().catch(()=>link.close());
    return;
  }
  if(record.type==='execute'){
    if(active)bad();
    const envelope=decodeRunnerFrame(JSON.stringify(record.envelope));
    if((envelope.type!=='turn'&&envelope.type!=='diagnostic')||envelope.runnerId!==runnerId||envelope.turnId===latestTurn)bad();
    protectedPaths=textPaths(record.protectedPaths);
    active=new ChildTurn(envelope);
    void execute(active,record.grant).catch(()=>link.close());
    return;
  }
  if(record.turnId===latestTurn)return; // Credit and cancellation can cross a terminal frame.
  if(!active||record.turnId!==active.address.turnId)bad();
  if(record.type==='credit'){active.credit();return;}
  if(record.type==='credentialGrant'){active.credentials(record);return;}
  active.command(record);
}
