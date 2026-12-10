import type { Cli, WeaveEvent } from '@weave/core';
import { adapters } from './adapters/index.js';
import type { CliAdapterSpec, NormalizedEvent } from './adapters/types.js';
export { packet } from './adapters/protocol.js';

export const normalizeEvent = (cli:Cli,value:unknown):NormalizedEvent=>adapters[cli].normalize(value);

/** Join adjacent Antigravity text deltas before they consume Weave event slots. */
export function streamEvents(cli:Cli|CliAdapterSpec){
  const spec=typeof cli==='string'?adapters[cli]:cli;
  let pending:{id:string;kind:'message'|'reasoning';text:string}|undefined;
  const flush=():WeaveEvent[]=>{
    if(!pending)return [];
    const {kind,text}=pending;
    pending=undefined;
    return [{kind,text}];
  };
  return {
    flush,
    accept(value:unknown):NormalizedEvent{
      const normalized=spec.normalize(value);
      const id=spec.fragmentKey?.(value), fragment=normalized.events[0];
      if(id!==undefined&&normalized.events.length===1&&
        (fragment.kind==='message'||fragment.kind==='reasoning')){
        const events=pending&&(pending.id!==id||pending.kind!==fragment.kind||
          pending.text.length+fragment.text.length>12000)?flush():[];
        if(pending)pending.text+=fragment.text;
        else pending={id,kind:fragment.kind,text:fragment.text};
        return {events};
      }
      if(!normalized.events.length)return normalized;
      return {...normalized,events:[...flush(),...normalized.events]};
    },
  };
}
