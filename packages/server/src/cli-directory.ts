import { CLI_CATALOG, CLI_IDS } from '@knotu/core';
import type { Cli, Permission } from '@knotu/core';
import { adapters } from './adapters/index.js';
import type { cliCapabilities } from './runner.js';

type Capabilities=ReturnType<typeof cliCapabilities>&{reviewTests:boolean};
export type CliDescriptor={
  id:Cli;label:string;command:string;enabled:boolean;available:boolean;reason?:string;
  permissions:{id:Permission;available:boolean;reason?:string}[];
  defaultPermission:Permission;capabilities:Capabilities;providerKind?:string;
};

export function cliDirectory(enabled:readonly Cli[],detect:(id:Cli)=>boolean,caps:Record<string,Capabilities>):CliDescriptor[]{
  return CLI_IDS.map(id=>{
    const adapter=adapters[id],core=CLI_CATALOG[id],capabilities=caps[id];
    const active=enabled.includes(id),available=detect(id),sandbox=capabilities.sandbox;
    const write=!(core.sandboxedWrite&&sandbox?.available===false);
    return {id,label:adapter.label,command:adapter.command,enabled:active,available,capabilities,
      reason:!active?'已停用':!available?'未安装':undefined,providerKind:core.providerKind,
      defaultPermission:write?'workspace-write':'workspace-write-no-shell',
      permissions:[
        {id:'read-only',available:true},
        {id:'workspace-write',available:write,reason:write?undefined:sandbox?.reason??undefined},
        ...(core.noShell?[{id:'workspace-write-no-shell' as const,available:true}]:[]),
        {id:'full',available:true},
      ],
    };
  });
}
