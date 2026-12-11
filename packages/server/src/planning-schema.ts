import { CLI_IDS } from '@knotu/core';
import type { Data, Json } from '@knotu/core';
import type { OutputStage } from './planning-protocol.js';

type Schema = Record<string, unknown>;
const string = {type:'string'};
const integer = {type:'integer'};
const boolean = {type:'boolean'};
const enumeration = (...values:string[]):Schema => ({type:'string',enum:values});
const array = (items:Schema):Schema => ({type:'array',items});
const nullable = (schema:Schema):Schema => ({anyOf:[schema,{type:'null'}]});
const object = (properties:Record<string,Schema>,optional:Record<string,Schema>={}):Schema => {
  const fields={...properties,...Object.fromEntries(Object.entries(optional).map(([key,schema])=>[key,nullable(schema)]))};
  return {type:'object',properties:fields,required:Object.keys(fields),additionalProperties:false};
};

const cli=enumeration(...CLI_IDS);
const permission=enumeration('read-only','workspace-write','workspace-write-no-shell');
const fieldType=enumeration('string','number','boolean','object','array','artifact');
const workspace=enumeration('shared','worktree');
const input=object({name:string,type:fieldType,source:string,first:boolean,rework:boolean});
const field=object({name:string,type:fieldType},{note:string,publish:string,artifactKind:enumeration('file','git-commit')});
const condition=object({op:enumeration('always','never','equals','gte','lt','contains','round','custom')},
  {field:string,value:{type:['string','number','boolean']},expr:string});
const team=object({allowedClis:array(cli),maxAgents:integer,maxConcurrent:integer,
  permissionCeiling:enumeration('read-only','workspace-write'),
  budget:object({maxDispatches:integer,maxWallTimeSeconds:integer})},{defaultWorkspace:workspace});
const nodeType=(type:string,optional:Record<string,Schema>={})=>object({id:string,type:enumeration(type)},{name:string,...optional});
const node={anyOf:[
  nodeType('start'),nodeType('branch'),
  nodeType('agent',{cli,prompt:string,inputs:array(input),fields:array(field),delivery:enumeration('single','stream'),
    permission,workspace,allowAskUser:boolean,reviewTests:boolean,sessionPolicy:enumeration('fresh','run','persistent'),shareContext:enumeration('none','summary'),
    summaryLimit:integer,providerProfile:string,team,clearTeam:boolean}),
  nodeType('pool',{worker:string,source:string,items:array(object({description:string},{taskId:string})),maxConcurrent:integer,maxRetries:integer}),
  nodeType('approval',{inputs:array(input),prompt:string}),
  nodeType('end',{requiredHumanApproval:string,deliver:{...string,description:'节点ID.字段名，例如 review.report'},finish:enumeration('first','all')}),
  nodeType('loop',{maxReworks:integer}),
  nodeType('join',{joinMode:enumeration('all','any'),pairMode:enumeration('arrival','task'),mergeArtifacts:boolean}),
  nodeType('discussion',{inputs:array(input),participants:array(string),moderator:string,topic:string,topicSource:string,
    maxRounds:integer,endWhen:enumeration('consensus','moderator','maxRounds'),keepRecentRounds:integer}),
]};
const endpoint={from:string,to:string};
const binding={source:string,target:string};
const fieldMap=object({outputs:array(string),inputs:array(string),links:array(object(binding,{key:string}))},{
  messageFields:array(field),reducers:array(object({field:string,reducer:string})),
});
const change=object({},{
  reset:boolean,name:string,goal:string,limit:integer,dispatch:enumeration('pipeline','serial'),nodes:array(node),
  edges:array(object(endpoint,{when:condition,first:condition,rework:condition,bindings:array(object(binding)),fieldMap,clearBindings:boolean,clearFieldMap:boolean,clearInputMap:boolean})),
  removeNodes:array(string),removeEdges:array(object(endpoint)),removeChannels:array(string),
  channels:array(object({id:string,...endpoint,kinds:array(enumeration('delegate','message','ask')),maxCalls:integer})),
});
export const humanApprovalPolicies=['none','before-publish','custom'] as const;
export const planningControls=['loop','discussion','pool'] as const;
const restatement=object({
  goal:string,deliverable:string,acceptance:string,scope:enumeration('read-only','worktree','result-branch','current-branch'),
  assumptions:array(string),roles:array(object({id:string,name:string,cli,permission,responsibility:string})),
  bounds:object({limit:integer},{maxReworks:integer}),
},{humanApproval:enumeration(...humanApprovalPolicies),controls:array(enumeration(...planningControls)),
  summary:string,changes:array(string),teamSuggestion:object({reason:string})});
export const modelRestatementKeys=Object.keys(restatement.properties as object);
const questions=array(object({category:enumeration('access','acceptance','input'),text:string,options:array(string)}));

export function planningSchema(allowed:OutputStage[]):Schema {
  const payload={clarify:{questions},restate:{restatement},plan:{change}};
  const stageSchema=(stage:OutputStage)=>object({stage:enumeration(stage),...payload[stage]},{
    notes:string,...(stage==='plan'?{walkthrough:string}:{}),
  });
  return allowed.length===1?stageSchema(allowed[0]):object({response:{anyOf:allowed.map(stageSchema)}});
}

function clearField(item:Data,flag:string,field:string){
  if(item[flag]===true){
    if(Object.hasOwn(item,field))throw Error('无法同时设置并清除 '+field+'。');
    item[field]=null;
  }
  delete item[flag];
}

export function normalizeStructuredPlan(value:Data):Data {
  const visit=(item:Json):Json=>{
    if(Array.isArray(item))return item.map(visit);
    if(!item||typeof item!=='object')return item;
    return Object.fromEntries(Object.entries(item).filter(([,child])=>child!==null).map(([key,child])=>[key,visit(child)]));
  };
  const response=value.response;
  const root=Object.keys(value).length===1&&response&&typeof response==='object'&&!Array.isArray(response)?response:value;
  const normalized=visit(root) as Data;
  if(normalized.stage==='plan'){
    const patch=normalized.change as Data;
    if(Array.isArray(patch?.nodes))for(const node of patch.nodes){
      if(node&&typeof node==='object'&&!Array.isArray(node))clearField(node,'clearTeam','team');
    }
    if(Array.isArray(patch?.edges))for(const edge of patch.edges){
      if(!edge||typeof edge!=='object'||Array.isArray(edge))continue;
      clearField(edge,'clearBindings','bindings');
      clearField(edge,'clearFieldMap','fieldMap');
      clearField(edge,'clearInputMap','inputMap');
      const map=edge.fieldMap as Data;
      if(Array.isArray(map?.reducers)){
        const entries=map.reducers.map(value=>{
          const entry=value as Data;
          if(typeof entry?.field!=='string'||typeof entry.reducer!=='string')throw Error('聚合字段无效。');
          return [entry.field,entry.reducer] as const;
        });
        if(new Set(entries.map(([key])=>key)).size!==entries.length)throw Error('聚合字段重复。');
        map.reducers=Object.fromEntries(entries);
      }
    }
  }
  return normalized;
}
