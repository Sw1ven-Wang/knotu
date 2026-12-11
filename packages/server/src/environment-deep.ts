import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { Cli, WeaveEvent } from '@weave/core';
import { AgentTools, encodeToolArguments, fallbackCommand, submitTool } from './agent-tools.js';
import { cliCapabilities, parseFinal } from './runner.js';
import type { CliAdapter, TurnOptions } from './runner.js';
import type { TurnFiles } from './turn-files.js';
import { ownsTurnConnection } from './process-tree.js';
import type { ProcessIdentity } from './process-tree.js';
import { checkPermission } from './environment.js';

const stages=[
  {id:'start',label:'CLI 启动'},
  {id:'model',label:'模型响应'},
  {id:'tool',label:'Weave 工具调用'},
  {id:'verify',label:'提交校验'},
];
type Stage=typeof stages[number]&{status:'pending'|'ok'|'fail'|'skip';summary:string};
export type DeepResult={cli:Cli;status:'running'|'done'|'failed';checkedAt:string;durationMs:number;stages:Stage[]};
export function pendingDeep(cli:Cli):DeepResult{
  return {cli,status:'running',checkedAt:new Date().toISOString(),durationMs:0,
    stages:stages.map(stage=>({...stage,status:'pending',summary:'等待此阶段。'}))};
}
function errorSummary(error:unknown) {
  const message=error instanceof Error?error.message:'';
  if(/quota|rate.limit|429|额度|余额/i.test(message))return '模型服务拒绝了请求，请检查额度或稍后重试。';
  if(/auth|login|logged|credential|40[13]|认证|登录/i.test(message))return 'CLI 未能通过模型认证，请检查本机登录。';
  if(/timeout|超时|abort/i.test(message))return '模型回合超过等待时间或已取消。';
  return 'CLI 回合未完成，可在终端检查本机 CLI 和沙箱设置。';
}

export async function deepTurn(options:{
  cli:Cli;adapter:CliAdapter;tools:AgentTools;turns:TurnFiles;denyRead:string[];secrets:string[];signal:AbortSignal;
  update:(result:DeepResult)=>void;onProcess:NonNullable<TurnOptions['onProcess']>;onCleanup:NonNullable<TurnOptions['onCleanup']>;
  observe?:(event:WeaveEvent)=>void|Promise<void>;
}){
  const {cli,adapter,tools,turns}=options, result=pendingDeep(cli), started=performance.now();
  const challenge='weave-'+randomUUID().slice(0,8);
  const mcp=cliCapabilities(cli).mcp;
  const permission=checkPermission(cli,'workspace-write').status==='ok'?'workspace-write':'read-only';
  let identity:ProcessIdentity|undefined, toolCalled=false, verified=false, json=false, model=false, launch=false;
  let technicalFailure='';
  const set=(id:string,status:Stage['status'],summary:string)=>{
    Object.assign(result.stages.find(item=>item.id===id)!,{status,summary});
    options.update(structuredClone(result));
  };
  let cwd:string|undefined, directory:string|undefined, credential:ReturnType<AgentTools['open']>|undefined;
  try{
    cwd=await mkdtemp(join(tmpdir(),'weave-environment-'));
    directory=turns.create();
    credential=tools.open(directory,[submitTool],(_name,args)=>{
      model=true;
      if(result.stages[1].status==='pending')set('model','ok','模型已响应。');
      toolCalled=true;
      set('tool','ok','已收到 weave_submit 调用。');
      const fields=args.fields as Record<string,unknown>|undefined;
      if(fields?.code===challenge){verified=true;set('verify','ok','校验码一致。');return {message:'校验通过，请结束回合。'};}
      set('verify','fail','提交的校验码与请求不一致。');
      return {error:'校验码不一致。'};
    },(client,server)=>ownsTurnConnection(identity,client,server));
    const entry=fileURLToPath(new URL('../bin/weave.mjs',import.meta.url));
    const fallback=mcp?undefined:fallbackCommand(credential.path,['weave_submit']);
    const args=JSON.stringify({fields:{code:challenge}});
    const helper=fallback?.command??(JSON.stringify(process.execPath)+' '+JSON.stringify(entry)+' tool');
    const prompt='这是 Weave 环境验证。请勿读写文件或执行其它命令。请只调用一次 weave_submit，提交 '+args+' 并立即结束。'+
      (mcp?' MCP 工具名为 mcp__weave__weave_submit。':
        ' 使用获准命令 '+helper+(fallback?' weave_submit --base64 '+encodeToolArguments({fields:{code:challenge}}):" weave_submit --json '"+args+"'")+'。若命令不可用，直接返回最终 JSON '+JSON.stringify({code:challenge})+'。');
    const delay=AbortSignal.timeout(120000);
    for await(const event of adapter.startTurn({
      prompt,cwd,env:{WEAVE_TURN_FILE:credential.path},secrets:[credential.token,...options.secrets],turnDirectory:directory,permission,denyRead:options.denyRead,structured:false,
      signal:AbortSignal.any([options.signal,delay]),
      mcp:mcp?{command:process.execPath,args:[entry,'mcp','--credential-file',credential.path]}:undefined,
      toolRule:fallback?.rule,
      onProcess:async processIdentity=>{
        await options.onProcess(processIdentity);identity=processIdentity;
        launch=true;set('start','ok','以'+(permission==='read-only'?'只读':'工作区可写')+'权限启动。');
      },
      onCleanup:options.onCleanup,
    })){
      await options.observe?.(event);
      if(event.kind==='session'&&!launch){launch=true;set('start','ok','CLI 已报告会话。');}
      if(event.kind==='message'||event.kind==='tool_call'||event.kind==='usage'||(event.kind==='result'&&event.output.message)){
        if(!model){model=true;set('model','ok','模型已响应。');}
      }
      if(!mcp&&event.kind==='result'){
        try{json=parseFinal(event.output.message).code===challenge;}catch{ /* Invalid final JSON. */ }
      }
    }
  }catch(error){technicalFailure=errorSummary(error);}
  finally{
    credential?.close();
    if(directory)turns.remove(directory);
    if(cwd)await rm(cwd,{recursive:true,force:true}).catch(()=>{});
  }
  if(!launch)set('start','fail',technicalFailure||'CLI 未能启动，请检查安装。');
  if(!model)set('model',launch?'fail':'skip',launch?(technicalFailure||'启动后未收到模型响应。'):'CLI 没有启动。');
  if(!toolCalled)set('tool',model?(json?'skip':'fail'):'skip',json?'命令工具未提交，已回退到最终 JSON。':model?
    (mcp?'模型已响应，但没有调用 weave_submit，请检查 CLI 的 MCP 加载状态。':'模型没有通过命令工具提交。'):'模型没有响应。');
  if(!verified){
    if(json)set('verify','ok','最终 JSON 的校验码一致。');
    else if(!toolCalled)set('verify',model?'fail':'skip',model?'未收到可校验的提交。':'没有可校验的提交。');
  }
  if((verified||json)&&technicalFailure)set('verify','fail','已收到正确校验码，但 '+technicalFailure);
  result.status=(verified||json)&&!technicalFailure?'done':'failed';
  result.checkedAt=new Date().toISOString();
  result.durationMs=Math.round(performance.now()-started);
  options.update(structuredClone(result));
}
