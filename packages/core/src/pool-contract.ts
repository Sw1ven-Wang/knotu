import type { AgentNode, Input, PoolNode } from './types.js';

export const poolLimits={items:32,concurrent:4,retries:1,itemBytes:4096,totalBytes:65536,outputBytes:4096};

export function poolInputs(node:PoolNode):Input[]{
  return node.source?[{name:'items',type:'array',source:node.source,first:true,rework:true}]:[];
}

export function poolItemsIssue(items:unknown):string {
  if(!Array.isArray(items)||items.length>poolLimits.items)return '任务池需要最多 32 项的数组。';
  let total=2+Math.max(0,items.length-1);
  for(const item of items){
    if(!item||typeof item!=='object'||Array.isArray(item)||
      Object.hasOwn(item,'taskId')&&(typeof item.taskId!=='string'||item.taskId.length>200))
      return '每个池项须为 JSON 对象，业务 taskId 为最多 200 字的文本。';
    let bytes=0;
    for(const character of JSON.stringify(item)){
      const code=character.codePointAt(0)!;
      bytes+=code<0x80?1:code<0x800?2:code<0x10000?3:4;
    }
    if(bytes>poolLimits.itemBytes)return '单个池项不能超过 4 KiB。';
    total+=bytes;
  }
  return total>poolLimits.totalBytes?'任务池输入总大小不能超过 64 KiB。':'';
}

export function validPoolWorker(worker:AgentNode){
  return worker.permission==='read-only'&&!worker.team&&!worker.reviewTests&&!worker.allowAskUser&&worker.delivery!=='stream'&&
    !worker.fields?.some(field=>field.type==='artifact');
}
