import { isCli } from '@knotu/core';
import type { Cli, KnotuEvent } from '@knotu/core';
import { HttpError,type Store } from './store.js';

const buckets=['uncached','cache_read','cache_write','output','thinking'] as const;
const billable=buckets.slice(0,4);
type Counters=Partial<Record<typeof buckets[number],number>>;
type Usage=Extract<KnotuEvent,{kind:'usage'}>;
type Rule={cli:Cli;provider?:string;model?:string;rates:Counters};
type Context={id:string;cli:Cli;scope:string;session?:string;resumed:boolean;model?:string;provider?:string;
  workflowId?:string;runId?:string;node?:string;source:'dispatch'|'planning'|'deep'};

const sum=(a:Counters,b:Counters)=>Object.fromEntries(buckets.map(key=>[key,(a[key]??0)+(b[key]??0)])) as Counters;

export class UsageLedger {
  constructor(private readonly store:Store){}

  record(context:Context,event:Usage):Usage {
    const current:Counters={uncached:event.uncached??event.input,cache_read:event.cached,cache_write:event.cacheWrite,
      output:event.output,thinking:event.thinking};
    if(buckets.every(key=>current[key]===undefined))return event;
    const {db}=this.store;
    return this.store.transaction(()=>{
      const model=event.model??context.model??'';
      const id=context.id;
      if(db.prepare('SELECT 1 FROM turn_usage WHERE id=?').get(id))return event;
      const key=event.cumulative&&context.session?JSON.stringify([context.cli,context.scope,context.session]):undefined;
      const saved=key&&db.prepare('SELECT counters FROM usage_watermarks WHERE scope=?').get(key)?.counters;
      const previous=saved?JSON.parse(String(saved)) as Counters:undefined;
      const delta:Counters={...current};
      if(key){
        for(const name of buckets){
          const amount=current[name], before=previous?.[name];
          if(amount===undefined)continue;
          // An externally created/legacy session has no known initial watermark.
          delta[name]=before===undefined?(context.resumed?undefined:amount):amount>=before?amount-before:undefined;
        }
        db.prepare('INSERT OR REPLACE INTO usage_watermarks VALUES (?,?)').run(key,JSON.stringify({...previous,
          ...Object.fromEntries(Object.entries(current).filter(([,value])=>value!==undefined))}));
      }
      db.prepare('INSERT INTO turn_usage VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,context.workflowId??null,context.runId??null,
        context.node??null,context.source,context.cli,context.provider??'',model,
        ...buckets.map(name=>delta[name]??null),this.store.timestamp());
      const hasInput=delta.uncached!==undefined||delta.cache_read!==undefined||delta.cache_write!==undefined;
      return {kind:'usage',input:hasInput?(delta.uncached??0)+(delta.cache_read??0)+(delta.cache_write??0):undefined,
        uncached:delta.uncached,cached:delta.cache_read,cacheWrite:delta.cache_write,output:delta.output,thinking:delta.thinking,model:model||undefined};
    });
  }

  pricing():Rule[]{
    const json=this.store.db.prepare("SELECT value FROM workspace_settings WHERE key='pricing'").get()?.value;
    return json?JSON.parse(String(json)):[];
  }

  setPricing(input:unknown){
    if(!Array.isArray(input)||input.length>100)throw new HttpError(422,'请提供最多 100 条单价规则。');
    const rules:Rule[]=[],selectors=new Set<string>();
    for(const item of input){
      const {cli,provider,model,rates}=item??{};
      const valid=(value:unknown)=>value===undefined||typeof value==='string'&&value.length>0&&value.length<=180;
      if(!isCli(cli)||!valid(provider)||!valid(model)||!rates||
        Object.keys(rates).some(key=>!billable.includes(key as typeof buckets[number]))||
        !billable.every(key=>typeof rates[key]==='number'&&Number.isFinite(rates[key])&&rates[key]>=0&&rates[key]<=1e6))
        throw new HttpError(422,'单价须按 CLI 及可选提供方、模型配置四项非负 USD/百万 token 数值。');
      const selector=JSON.stringify([cli,provider,model]);
      if(selectors.has(selector))throw new HttpError(422,'同一 CLI、提供方及模型只能配置一条规则。');
      selectors.add(selector);
      rules.push({cli,provider,model,rates});
    }
    this.store.db.prepare("INSERT OR REPLACE INTO workspace_settings VALUES ('pricing',?)").run(JSON.stringify(rules));
    return rules;
  }

  view(filter:{runId?:string;workflowId?:string}={}){
    const where=filter.runId?'WHERE run_id=?':filter.workflowId?'WHERE workflow_id=?':'';
    const rows=this.store.db.prepare(`SELECT cli,coalesce(node,'') AS node,provider,model,source,count(*) AS calls,
      count(CASE WHEN uncached IS NOT NULL OR output IS NOT NULL THEN 1 END) AS measured,
      ${buckets.map(key=>'sum('+key+') AS '+key).join(',')} FROM turn_usage ${where} GROUP BY cli,node,provider,model,source`)
      .all(...(filter.runId?[filter.runId]:filter.workflowId?[filter.workflowId]:[]));
    const rules=this.pricing();
    type Total={tokens:Counters;calls:number;priced:number;measured:number;cost:number};
    const empty=():Total=>({tokens:{},calls:0,priced:0,measured:0,cost:0});
    const total=empty(),byCli=new Map<string,Total>(),byNode=new Map<string,Total>(),bySource=new Map<string,Total>();
    for(const row of rows){
      const rates=rules.filter(rule=>rule.cli===row.cli&&(!rule.provider||rule.provider===row.provider)&&(!rule.model||rule.model===row.model))
        .sort((a,b)=>(Number(Boolean(b.provider))*2+Number(Boolean(b.model)))-(Number(Boolean(a.provider))*2+Number(Boolean(a.model))))[0]?.rates;
      const amounts=Object.fromEntries(buckets.map(key=>[key,Number(row[key]??0)])) as Counters;
      const measured=Number(row.measured),calls=Number(row.calls);
      const update=(group:Total)=>{
        group.tokens=sum(group.tokens,amounts);group.calls+=calls;group.measured+=measured;
        if(rates&&measured){
          group.priced+=measured;
          group.cost+=billable.reduce((cost,key)=>cost+(amounts[key]??0)*(rates[key]??0),0)/1e6;
        }
      };
      update(total);
      for(const [key,map] of [[row.cli,byCli],[row.node,byNode],[row.source,bySource]] as const){
        if(!key)continue;
        const label=String(key),group=map.get(label)??empty();
        update(group);map.set(label,group);
      }
    }
    const format=({tokens,calls,measured,priced,cost}:Total)=>({tokens,calls,measured,
      costUsd:priced?cost:null,costStatus:!priced?'unknown':priced===calls?'known':'partial'});
    const groups=(map:Map<string,Total>)=>Object.fromEntries([...map].map(([key,value])=>[key,format(value)]));
    return {...format(total),byCli:groups(byCli),byNode:groups(byNode),bySource:groups(bySource)};
  }
}
