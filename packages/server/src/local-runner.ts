import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Cli, Permission } from '@knotu/core';
import { adapters } from './adapters/index.js';
import { encodeToolArguments, fallbackCommand } from './agent-tools.js';
import type { AgentTools, Tool } from './agent-tools.js';
import { wire } from './runner-protocol.js';
import { deepTurn } from './environment-deep.js';
import type { DeepTurn, ExecutionRunner, ProcessIdentity, RunnerTurn, TurnToolAccess } from './execution-runner.js';
import { homeIsolationStatus, homeMounts, isolateRepository, isolateTurn, probeBwrap, staticIsolationWarning } from './member-isolation.js';
import { connectionOwner, ownsTurnConnection, stopRecordedProcess } from './process-tree.js';
import { makeAdapter, resolveCommand } from './runner.js';
import type { CliAdapter } from './runner.js';
import { stateReadPaths } from './state-read-paths.js';
import type { TurnFiles } from './turn-files.js';

type ToolTransport = {path:string;token:string;rule?:string;needsCredentialEnv?:boolean};
const entry=fileURLToPath(new URL('../bin/knotu.mjs',import.meta.url));
const installation=fileURLToPath(new URL('../../../',import.meta.url));

export type LocalExecutionRunnerOptions = {
  workspace:string;
  worktreeRoot:string;
  protectedPaths:()=>string[];
  providerDirectory:string;
  tools:AgentTools;
  turnFiles:TurnFiles;
  timeoutOverride?:number;
  idleTimeoutMs:number;
  turnTimeoutMs:number;
};

export class LocalExecutionRunner implements ExecutionRunner {
  private readonly native = new Map<Cli,CliAdapter>();
  private readonly transports = new Map<string,ToolTransport>();

  constructor(private readonly options:LocalExecutionRunnerOptions){
    const {workspace,timeoutOverride,idleTimeoutMs,turnTimeoutMs}=options;
    for(const cli of Object.keys(adapters) as Cli[])
      this.native.set(cli,makeAdapter(cli,workspace,timeoutOverride,idleTimeoutMs,turnTimeoutMs));
  }

  available(cli:Cli){return Boolean(resolveCommand(cli,this.options.workspace));}
  needsPrivateProviderKey(cli:Cli){return Boolean(adapters[cli].privateProviderKey);}
  stopOrphanProcess(identity:ProcessIdentity){
    return identity.runnerId!==undefined||identity.epoch!==undefined?Promise.resolve(false):stopRecordedProcess(identity);
  }
  connectionOwner(entries:{identity:ProcessIdentity;owner:string}[],client:number,server:number){
    return connectionOwner(entries,client,server);
  }
  isolationWarning(cli:Cli,permission:Permission|undefined,enabled:boolean){
    return staticIsolationWarning(cli,permission,enabled);
  }

  probeIsolation(cli:Cli,{node,planning,member,staticIsolation,permission}:Parameters<ExecutionRunner['probeIsolation']>[1]){
    const bubblewrap=(node||planning)&&probeBwrap();
    const outer=bubblewrap&&bubblewrap.outer;
    const nestedShell=adapters[cli].nestedWriteIssue&&!planning&&(permission??'workspace-write')==='workspace-write';
    const nestedUnavailable=Boolean(outer&&nestedShell&&bubblewrap&&!bubblewrap.nested);
    const isolation={
      outerAvailable:Boolean(outer),nestedUnavailable,
      homeStatus:homeIsolationStatus(cli,permission,Boolean(planning||member||staticIsolation()),bubblewrap||{nested:false}),
      mountState:Boolean(outer&&permission!=='full'&&(planning||member||staticIsolation())&&!nestedUnavailable),
    };
    return isolation;
  }

  createTurnDirectory(){return this.options.turnFiles.create();}
  removeTurnDirectory(directory:string){this.options.turnFiles.remove(directory);}
  sweepTurnDirectories(){this.options.turnFiles.sweep();}
  openTools(directory:string,offers:Tool[],options:Parameters<ExecutionRunner['openTools']>[2]){
    const id=randomUUID();
    const credential=this.options.tools.open(directory,offers,async(name,args,callId)=>{
      const request=wire({...options.address,type:'toolRequest',name,args:options.scrub(args,credential.token),callId});
      const result=await options.call(request.name,request.args,credential.token,request.callId);
      const reply=wire({...options.address,type:'toolReply',callId,result:options.scrub(result,credential.token)});
      return reply.result;
    },(client,server)=>{
      const allowed=ownsTurnConnection(options.process(),client,server);
      if(!allowed)options.onUnauthorized();
      return allowed;
    });
    const transport:ToolTransport={path:credential.path,token:credential.token};
    const access:TurnToolAccess={
      id,close:()=>{this.transports.delete(id);credential.close();},
      fallbackExample(name,args){
        const fallback=fallbackCommand(credential.path,offers.map(tool=>tool.name));
        transport.rule=fallback?.rule;
        transport.needsCredentialEnv=!fallback;
        const launcher=fallback?.command??(JSON.stringify(process.execPath)+' '+JSON.stringify(entry)+' tool');
        const example=fallback?name+' --base64 '+encodeToolArguments(args):name+" --json '"+JSON.stringify(args)+"'";
        return {example:launcher+' '+example,encoded:Boolean(fallback)};
      },
    };
    this.transports.set(id,transport);
    return access;
  }

  runTurn(cli:Cli,turn:RunnerTurn){
    const {isolation,tools,useMcp,checkout,readOnlyRoots,externalConfigTargets,...request}=turn;
    const {cwd,permission,turnDirectory,planning,trustedReview,projectConfigRestricted}=request;
    const {workspace,worktreeRoot,turnFiles,providerDirectory,protectedPaths}=this.options;
    const adapter=adapters[cli], state=dirname(worktreeRoot);

    const restricted=projectConfigRestricted&&adapter.restrictedProject!=='settings';
    const launchCwd=planning||restricted||trustedReview&&!adapter.reviewInCheckout?undefined:cwd;
    const bubblewrap=isolation.outerAvailable?probeBwrap():undefined;
    const outer=bubblewrap?.outer;
    const boundedWrite=Boolean(outer&&isolation.mountState&&!planning&&permission!=='read-only'&&permission!=='full');
    const homeCli=boundedWrite||planning||trustedReview||permission==='read-only'?cli:undefined;
    const blocked=protectedPaths(), privateDirs=[turnFiles.root,providerDirectory];
    // The outer turn already masks the global state directory and rebinds the current checkout.
    const stateMasked=Boolean(outer&&isolation.mountState);
    const denyRead=adapter.readDeny?
      stateMasked?[...new Set([...blocked,providerDirectory])]:this.readDeny(checkout??cwd,turnDirectory):[];
    const repositoryOnly=Boolean(outer&&!isolation.mountState&&!isolation.nestedUnavailable&&readOnlyRoots.length);
    const repositoryRoots=checkout&&permission==='read-only'?[...readOnlyRoots,checkout]:readOnlyRoots;
    const home=outer&&(isolation.mountState||repositoryOnly)?homeMounts(homeCli,
      isolation.mountState?[state,...blocked,...privateDirs,...readOnlyRoots,...(boundedWrite?[checkout??workspace]:[])]:repositoryRoots,
      boundedWrite):undefined;
    const launcher=outer&&isolation.mountState?isolateTurn(outer,{
      state,workspace,cwd:launchCwd,checkout,ownTurn:turnDirectory,readOnlyRoots,home,boundedWrite,
      externalTargets:externalConfigTargets,readOnly:permission==='read-only',
      systemTmpResources:boundedWrite&&adapter.privateSystemTmp?[installation,process.execPath]:undefined,
      systemTmpLimited:bubblewrap?.sizedTmp,
      protectCheckoutMetadata:request.reviewTests||boundedWrite,blocked,privateDirs,
    }):outer&&repositoryOnly?isolateRepository(outer,launchCwd,repositoryRoots,home?.mounts):undefined;
    const stateDirectory=homeCli&&adapters[homeCli].isolatedState?.directory;
    const transport=tools?.id&&this.transports.get(tools.id)||undefined;
    return this.native.get(cli)!.startTurn({
      ...request,denyRead,launcher,
      denyWrite:isolation.nestedUnavailable?readOnlyRoots:undefined,
      boundedWrite,homeConfigRoot:home?.configRoot,
      isolatedStateRoot:launcher&&stateDirectory&&home?.configRoot?join(worktreeRoot,stateDirectory):undefined,
      mcp:useMcp&&transport?{command:process.execPath,args:[entry,'mcp','--credential-file',transport.path]}:undefined,
      env:transport&&!useMcp&&transport.needsCredentialEnv?{KNOTU_TURN_FILE:transport.path}:{},
      toolRule:transport?.rule,secrets:[transport?.token??'',...(request.secrets??[])],
    });
  }

  runDeepTurn(turn:DeepTurn){
    const {tools,turnFiles:turns,workspace}=this.options;
    const {cli}=turn;
    return deepTurn({...turn,tools,turns,adapter:this.native.get(cli)!,
      denyRead:adapters[cli].readDeny?this.readDeny(workspace):[],
    });
  }

  private readDeny(checkout:string,ownTurn?:string){
    const {worktreeRoot,protectedPaths,turnFiles,providerDirectory}=this.options;
    return stateReadPaths(dirname(worktreeRoot),checkout,[...protectedPaths(),turnFiles.root,providerDirectory],ownTurn);
  }
}
