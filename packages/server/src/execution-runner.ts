import type { Cli, Data, Permission, WeaveEvent } from '@weave/core';
import type { Tool } from './agent-tools.js';
import type { DeepResult } from './environment-deep.js';
import type { ProviderConfig } from './providers.js';
import type { HomeIsolationStatus } from './member-isolation.js';
export type { TurnEnvelope,RunnerEvent,RunnerCommand,ToolRequest,ToolReply,WorkspaceLeaseRef,ArtifactRef,CredentialRef } from './runner-protocol.js';
import type { RemoteRunner } from './runner-channel.js';
import type { TurnAddress } from './runner-protocol.js';
import type { PromptSection } from './turn-prompt.js';

// Persisted by the orchestrator and interpreted by the runner that owns the process.
export type ProcessIdentity = { pid: number; pgid: number | null; birth: string; platform: string; startedAt: string; runnerId?:string; epoch?:string };

export type TurnIsolation = {
  outerAvailable: boolean;
  nestedUnavailable: boolean;
  mountState: boolean;
  homeStatus?:HomeIsolationStatus;
};
export type TurnToolAccess = {
  id?:string;
  fallbackExample(name:string,args:unknown):{example:string; encoded:boolean};
  close():void;
};

export type TurnRequest = {
  cwd:string;
  prompt:string;
  signal:AbortSignal;
  sessionId?:string;
  permission?:Permission;
  profile?:ProviderConfig;
  model?:string;
  planning?:boolean;
  structured?:boolean;
  trustedReview?:boolean;
  projectConfigRestricted?:boolean;
  reviewTests?:boolean;
  timeoutMs?:number;
  idleTimeoutMs?:number;
  secrets?:string[];
  turnDirectory?:string;
  outputSchema?:Record<string,unknown>;
  promptSections?:PromptSection[];
  onPrompt?:(sections:PromptSection[],isolated:boolean)=>void;
  onProcess?:(identity:ProcessIdentity)=>void|Promise<void>;
  onCleanup?:(clean:boolean)=>void;
  onPlanningAnswer?:(text:string)=>void;
};

export type RunnerTurn = TurnRequest & {
  checkout?: string;
  readOnlyRoots: string[];
  externalConfigTargets?:readonly string[];
  isolation: TurnIsolation;
  tools?: TurnToolAccess;
  useMcp: boolean;
};
export type DeepTurn = {
  cli:Cli; secrets:string[]; signal:AbortSignal;
  update:(result:DeepResult)=>void;
  onProcess:(identity:ProcessIdentity)=>void|Promise<void>;
  onCleanup:(clean:boolean)=>void;
  observe?:(event:WeaveEvent)=>void|Promise<void>;
};

/** One execution machine. Ending iteration or aborting the supplied signal stops the active turn. */
export interface ExecutionRunner {
  readonly remote?:RemoteRunner;
  close?():Promise<void>;
  runTurn(cli:Cli,turn:RunnerTurn):AsyncIterable<WeaveEvent>;
  runDeepTurn(turn:DeepTurn):Promise<void>;
  available(cli:Cli):boolean;
  needsPrivateProviderKey(cli:Cli):boolean;
  stopOrphanProcess(identity:ProcessIdentity):Promise<boolean>;
  connectionOwner(entries:{identity:ProcessIdentity;owner:string}[],client:number,server:number):string|undefined;
  probeIsolation(cli:Cli,options:{
    node:boolean; planning:boolean; member:boolean; staticIsolation:()=>boolean; permission?:Permission;
  }):TurnIsolation;
  isolationWarning(cli:Cli,permission:Permission|undefined,enabled:boolean):string|undefined;
  createTurnDirectory():string;
  removeTurnDirectory(directory:string):void;
  sweepTurnDirectories():void;
  openTools(directory:string,offers:Tool[],options:{
    address:TurnAddress;
    scrub:<T>(value:T,token:string)=>T;
    call:(name:string,args:Record<string,unknown>,token:string,callId:string)=>Data|Promise<Data>;
    process:()=>ProcessIdentity|undefined;
    onUnauthorized:()=>void;
  }):TurnToolAccess;
}
