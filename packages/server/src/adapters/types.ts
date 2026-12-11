import type { Cli, Permission, WeaveEvent } from '@weave/core';
import type { ProviderConfig } from '../providers.js';
import type { TurnOptions } from '../runner.js';

export type Launch = { args: string[]; env: NodeJS.ProcessEnv };
export type NormalizedEvent = { events: WeaveEvent[]; answer?: unknown; failure?: string };
export type Sandbox = { available: boolean; missing: string[]; installCommand?: string; reason: string | null };
export type CommandResult = {stdout:string;stderr:string;code:number|string};
export type LoginStatus = {status:'ok'|'fail'|'warn'|'skip'; summary:string; fix?:{text:string;command?:string}; detail?:string};

export interface CliAdapterSpec {
  command: string;
  label: string;
  verifiedVersion: string;
  npm?: {name:string; entry:string};
  extraHomeBins?:readonly string[];
  windowsPath?: (localAppData:string)=>string;
  resumeCommand: string;
  mcp: boolean;
  streamJson: boolean;
  providerKind?: ProviderConfig['kind'];
  providerSummary: string;
  login: {
    args: string[];
    parse: (result:CommandResult,detail:string)=>LoginStatus|undefined;
  } | { manualCommand:string; summary:string };
  environment?: (env:NodeJS.ProcessEnv)=>NodeJS.ProcessEnv;
  sandbox?: ()=>Sandbox;
  nestedWriteIssue?: { static:string; member:string };
  readDeny?: boolean;
  privateProviderKey?: boolean;
  reviewInCheckout?: boolean;
  restrictedProject?:'neutral'|'settings'|'read-only';
  writableHome: readonly string[];
  homeConfigVariable?:string;
  privateSystemTmp?:boolean;
  channelWarning?: string;
  isolatedState?: {
    directory:string;
    prepare: (root:string,temp:string,configRoot:string)=>Promise<{mounts:string[]; env:NodeJS.ProcessEnv}>;
  };
  schema?: { flag:string; helpArgs:readonly string[]; inline:boolean };
  invocation: (prompt:string,output:string,planning:boolean,sessionId:string|undefined,modelArgs:string[],
    permission:Permission,mcpArgs:string[],trustedReview:boolean)=>{args:string[];input:string};
  providerArgs?: (profile:ProviderConfig,model:string|undefined,secretPath:string|undefined,launch:Launch)=>void;
  prepareLaunch?: (options:TurnOptions,temp:string,planning:boolean,
    provider:(secretPath?:string)=>Launch)=>Promise<{launch:Launch;mcpArgs:string[]}>;
  normalize: (value:unknown)=>NormalizedEvent;
  fragmentKey?: (value:unknown)=>string|undefined;
  planningEnvelope?: (line:string)=>boolean;
  readAnswer: (stdout:string,messageFile:string)=>unknown|Promise<unknown>;
}

export type AdapterRegistry = Readonly<Record<Cli,CliAdapterSpec>>;
