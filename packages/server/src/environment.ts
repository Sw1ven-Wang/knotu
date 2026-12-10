import { staticIsolationWarning, probeBwrap } from './member-isolation.js';
import { invalidateSchemaSupport } from './runner.js';
import { Agent as HttpAgent, get as httpGet } from 'node:http';
import { Agent as HttpsAgent, get as httpsGet } from 'node:https';
import { gitArgs, gitEnvironment } from './worktrees.js';
import { execFile } from 'node:child_process';
import { access, readFile, stat, statfs } from 'node:fs/promises';
import { constants } from 'node:fs';
import { availableParallelism, freemem, platform, release, tmpdir } from 'node:os';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import type { Cli, Graph, Permission } from '@weave/core';
import { gitDeliverySources, ancestors, schema, validateGraph, worktreeDefaults } from '@weave/core';
import { claudeEnvironment, cliEnvironment, redactSecrets } from './cli-environment.js';
import { claudeSandbox, cliIds, commands, resolveCommand, verifiedVersions } from './runner.js';
import { isLoopbackHost, providerForCli, Providers } from './providers.js';
import { invalidateSandboxCache } from './member-isolation.js';
import { teamReleaseIssues } from './team-release.js';

export type CheckStatus='ok'|'warn'|'fail'|'skip'|'na';
export type Check={id:string;label:string;status:CheckStatus;summary:string;detail?:string;condition?:'head-missing';fix?:{text:string;command?:string};durationMs:number};
type Answer=Omit<Check,'id'|'label'|'durationMs'>;
type Probe={id:string;label:string;run:(signal:AbortSignal)=>Promise<Answer>|Answer};
export type CheckEvent={type:'begin';checks:Pick<Check,'id'|'label'>[]}|{type:'check';check:Check}|{type:'end';checkedAt:string};
export const permissions:Record<Permission,string>={
  'read-only':'只读','workspace-write':'工作区内可写','workspace-write-no-shell':'工作区可写（无终端沙箱）',full:'完全访问',
};
const ok=(summary:string,detail?:string):Answer=>({status:'ok',summary,detail});
const warn=(summary:string,fix?:Check['fix'],detail?:string):Answer=>({status:'warn',summary,fix,detail});
const fail=(summary:string,fix?:Check['fix'],detail?:string):Answer=>({status:'fail',summary,fix,detail});
const skip=(summary:string):Answer=>({status:'skip',summary});
const na=(summary:string):Answer=>({status:'na',summary});
const gib=1024**3;
const within=(root:string,path:string)=>{
  const tail=relative(root,path);
  return !isAbsolute(tail)&&tail!=='..'&&!tail.startsWith('..'+sep);
};
export const isTemporaryWorkspace=(path:string)=>within(tmpdir(),path)||(process.platform!=='win32'&&within('/tmp',path));

export function checkPermission(cli:Cli,permission:Permission):Answer {
  if(permission==='workspace-write-no-shell'&&cli!=='claude')return na('仅 Claude Code 支持此权限档。');
  if(permission==='workspace-write'&&cli==='claude'){
    const sandbox=claudeSandbox();
    if(!sandbox.available){
      const {missing,installCommand:command}=sandbox;
      const summary=missing.length?'Claude 终端沙箱缺少 '+missing.join('、')+'。':
        sandbox.reason??'宿主机没有可用的终端沙箱。';
      return fail(summary,{text:command?'在 Debian 或 Ubuntu 安装缺失依赖，或选择无终端沙箱权限。':'请选择无终端沙箱的工作区权限。',command},
        missing.length?'PATH 未找到 '+missing.join('、'):undefined);
    }
  }
  return ok(permission==='full'?'CLI 支持完全访问，执行时会跳过权限限制。':'此权限档可选，实际执行可用深度检测确认。');
}

type CommandResult={stdout:string;stderr:string;code:number|string};
function command(argv:string[],args:string[],cwd:string,env:NodeJS.ProcessEnv,signal:AbortSignal):Promise<CommandResult>{
  return new Promise((resolve,reject)=>{
    signal.throwIfAborted();
    let killTimer:ReturnType<typeof setTimeout>|undefined;
    const child=execFile(argv[0],[...argv.slice(1),...args],{cwd,env,windowsHide:true,maxBuffer:96*1024},(error,stdout,stderr)=>{
      clearTimeout(killTimer);
      signal.removeEventListener('abort',stop);
      if(signal.aborted)return reject(signal.reason);
      resolve({stdout,stderr,code:error?.code??(error?'unknown':0)});
    });
    function stop(){
      killTimer=setTimeout(()=>{
        child.kill('SIGKILL');
        // A descendant may still hold the pipes. Release the probe slot after escalation.
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.stdin?.destroy();
        reject(signal.reason);
      },200);
      child.kill('SIGTERM');
    }
    signal.addEventListener('abort',stop,{once:true});
  });
}
const invocation=(args:string[],result:CommandResult)=>args.join(' ')+' → 退出码 '+result.code;
function safeEvidence(result:CommandResult,secrets:string[]){
  return redactSecrets(result.stderr,secrets).split(/\r?\n/).slice(-5).join('\n')
    .replace(/\b(?:bearer|token|api[_ -]?key|secret|authorization)\b[^\r\n]*/gi,'[已隐藏凭据行]')
    .replace(/\b[A-Za-z0-9_./+=-]{24,}\b/g,'[已隐藏]').slice(-700);
}
function login(cli:Cli,result:CommandResult):Answer{
  const args=cli==='codex'?['codex','login','status']:['claude','auth','status'];
  const detail=invocation(args,result);
  if(cli==='claude'){
    try{
      const status=JSON.parse(result.stdout);
      if(status.loggedIn===true&&result.code===0){
        const method:Record<string,string>={'claude.ai':'Claude 账号',claudeai:'Claude 账号',oauth:'OAuth',api_key:'API 密钥',bedrock:'Amazon Bedrock',vertex:'Google Vertex'};
        const subscriptions=new Map([['pro','Pro'],['max','Max'],['team','Team'],['enterprise','Enterprise'],['free','Free']]);
        const subscription=subscriptions.get(String(status.subscriptionType).toLowerCase());
        const name=Object.hasOwn(method,String(status.authMethod))?method[String(status.authMethod)]:'本机认证';
        return ok('已登录（'+name+(subscription?' · '+subscription+' 订阅':'')+'）。',detail);
      }
      if(status.loggedIn===false)return fail('Claude Code 尚未登录。',{text:'登录后重新检测。',command:'claude auth login'},detail);
    }catch{ /* Unknown CLI response. */ }
  }else{
    const output=result.stdout+'\n'+result.stderr;
    if(/not logged in|not authenticated/i.test(output))return fail('Codex 尚未登录。',{text:'登录后重新检测。',command:'codex login'},detail);
    if(result.code===0&&/logged in/i.test(output))return ok('已登录（'+(/chatgpt/i.test(output)?'ChatGPT':/api key/i.test(output)?'API 密钥':'本机认证')+'）。',detail);
  }
  return warn('登录命令未返回可识别的状态，请在本机确认。',{text:'在终端执行登录状态命令。',command:args.join(' ')},detail);
}

const [nodeMajor,nodeMinor]=process.versions.node.split('.').map(Number);
const hasScopedProxy=nodeMajor>24||(nodeMajor===24&&nodeMinor>=5);

async function providerStatus(url:URL,headers:Record<string,string>,proxyEnv:NodeJS.ProcessEnv|undefined,signal:AbortSignal){
  const tls=url.protocol==='https:';
  const Agent=tls?HttpsAgent:HttpAgent, get=tls?httpsGet:httpGet;
  // Node 24.5+ supports request-scoped proxy settings without changing the server's global agent.
  const agent=new Agent({proxyEnv:hasScopedProxy?proxyEnv:undefined,keepAlive:false});
  try{
    return await new Promise<number>((resolve,reject)=>{
      const request=get(url,{agent,headers,signal},response=>{
        const code=response.statusCode;
        response.destroy();
        if(code)resolve(code);
        else reject(Error('Missing HTTP status'));
      });
      request.on('error',error=>reject(signal.aborted?signal.reason:error));
    });
  }finally{agent.destroy();}
}

export class Environment {
  private cached?:{at:number;checkedAt:string;checks:Check[]};
  private pending?:{promise:Promise<{checkedAt:string;checks:Check[]}>;listeners:Set<(event:CheckEvent)=>void>;events:CheckEvent[]};
  private epoch=0;
  private slots=0;
  private enabledKey?:string;
  private readonly childStops=new Map<AbortController,number>();
  private waiting:(()=>void)[]=[];
  constructor(private workspace:string,private state:string,private providers:Providers,private maxCli:number,private timeoutMs=8000,private enabledClis:()=>Cli[]=()=>cliIds,private staticIsolation:()=>boolean=()=>true){}
  invalidate(){this.cached=undefined;this.epoch++;invalidateSandboxCache();invalidateSchemaSupport();}
  private async child<T>(fn:(signal:AbortSignal)=>Promise<T>,signal:AbortSignal){
    if(this.slots>=2)await new Promise<void>(resolve=>this.waiting.push(resolve));
    else this.slots++;
    const stop=new AbortController();
    this.childStops.set(stop,Date.now());
    try{
      signal.throwIfAborted();
      return await fn(AbortSignal.any([signal,stop.signal]));
    }finally{
      this.childStops.delete(stop);
      const next=this.waiting.shift();if(next)next();else this.slots--;
    }
  }
  stuckProbes(){return [...this.childStops].filter(([,time])=>Date.now()-time>this.timeoutMs+200);}
  stopStuckProbes(){const stuck=this.stuckProbes();for(const [controller] of stuck)controller.abort();return stuck.length;}

  private async probes():Promise<Probe[]>{
    const env=cliEnvironment(process.env), secrets=Object.entries(env).flatMap(([key,value])=>
      value&&/KEY|TOKEN|SECRET|PASSWORD/i.test(key)?[value]:[]);
    const proxyEnv={...process.env};
    const proxyConfigured=Boolean(proxyEnv.HTTP_PROXY||proxyEnv.http_proxy||proxyEnv.HTTPS_PROXY||proxyEnv.https_proxy);
    const configs=this.providers.list();
    const profiles=new Map(configs.map(profile=>{
      try{const configured=this.providers.load(profile.id,profile.kind==='openai'?'codex':'claude');
        if(configured.secret)secrets.push(configured.secret);
        return [profile.id,configured] as const;
      }catch{return [profile.id,undefined] as const;}
    }));
    const redact=(value:string)=>redactSecrets(value,secrets);
    const gitEnv={...gitEnvironment(),GIT_OPTIONAL_LOCKS:'0'};
    const git=(args:string[],signal:AbortSignal)=>this.child(active=>command(
      ['git'],gitArgs(this.workspace,args),this.workspace,gitEnv,active),signal);
    const probes:Probe[]=[
      {id:'host.node',label:'Node.js',run:()=>Number(process.versions.node.split('.')[0])>=24?ok(process.version):fail('Weave 需要 Node.js 24 或更新版本。',{text:'更新 Node.js 并重新启动 Weave。'})},
      {id:'host.weave',label:'Weave',run:async()=>ok('版本 '+JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8')).version)},
      {id:'host.platform',label:'平台',run:()=>ok(platform()+' '+process.arch+' · '+release())},
      {id:'host.outer-isolation',label:'外层隔离',run:()=>{
        const warning=staticIsolationWarning(undefined,undefined,this.staticIsolation());
        return warning?warn(warning):ok(probeBwrap().nested?'Bubblewrap 外层和嵌套命名空间可用。':'Bubblewrap 外层命名空间可用，嵌套不可用。');
      }},
      {id:'host.workspace',label:'项目目录',run:async()=>{try{return (await stat(this.workspace)).isDirectory()?ok(redact(this.workspace)):fail('项目路径不是目录。');}catch{return fail('项目目录无法访问。',{text:'确认目录存在，再以正确路径启动 Weave。'});}}},
      {id:'host.tmp',label:'隔离路径',run:()=>isTemporaryWorkspace(this.workspace)?warn('项目位于临时目录，隔离项目的 Git 元数据可能在沙箱可写范围内。',{text:'将项目移到非临时目录后再使用隔离。'}):ok('项目位于非临时目录。')},
      {id:'host.state',label:'状态目录',run:async()=>{try{await access(this.state,constants.W_OK);return ok('状态目录可写。',redact(this.state));}catch{return fail('状态目录不可写。',{text:'检查 Weave 状态目录的权限和磁盘。'});}}},
      {id:'host.disk',label:'磁盘空间',run:async()=>{
        const fs=await statfs(this.state), free=fs.bavail*fs.bsize;
        const summary='状态磁盘剩余 '+(free/gib).toFixed(1)+' GiB。';
        return free<1e9?warn(summary,{text:'释放状态磁盘空间，建议保留至少 1 GB。'}):ok(summary);
      }},
      {id:'host.memory',label:'内存与 CLI 并发',run:()=>{
        const free=freemem(), summary='可用 '+(free/gib).toFixed(1)+' GiB，CLI 并发上限 '+this.maxCli+'。';
        return free/this.maxCli<gib||this.maxCli>availableParallelism()?warn(summary,{text:'内存或 CPU 偏紧，可降低 --max-cli。'}):ok(summary);
      }},
      {id:'host.git',label:'Git 版本',run:async signal=>{
        const result=await git(['--version'],signal);
        const version=result.stdout.match(/git version (\d+(?:\.\d+){1,3})/)?.[1];
        return result.code===0&&version?ok('Git '+version,invocation(['git','--version'],result)):
          warn('Git 命令不可用，不能使用 worktree 或 Git 产物。',{text:'安装 Git 并把它加入 PATH。'},invocation(['git','--version'],result));
      }},
      {id:'host.repository',label:'Git 仓库',run:async signal=>{
        const args=['rev-parse','--is-inside-work-tree'],result=await git(args,signal);
        return result.code===0&&result.stdout.trim()==='true'?ok('项目位于 Git 工作树内。',invocation(['git',...args],result)):
          warn('项目不是可用的 Git 工作树。',{text:'需要隔离时请选择有提交的 Git 项目。'},invocation(['git',...args],result));
      }},
      {id:'host.head',label:'Git 基准 HEAD',run:async signal=>{
        const args=['rev-parse','--verify','HEAD^{commit}'],result=await git(args,signal);
        const hash=result.stdout.trim();
        return result.code===0&&/^[0-9a-f]{40,64}$/.test(hash)?ok('HEAD '+hash.slice(0,12),invocation(['git',...args],result)+'\n'+hash):
          ({...warn('没有可用的 HEAD，隔离运行需要一个基准提交。',{text:'确认项目是 Git 仓库且已有提交。'},invocation(['git',...args],result)),condition:'head-missing'});
      }},
      {id:'host.clean',label:'工作树状态',run:async signal=>{
        const args=['status','--porcelain=v1','--untracked-files=normal','--ignore-submodules=all'],result=await git(args,signal);
        if(result.code!==0)return skip('无法读取 Git 工作树状态。');
        return result.stdout.trim()?warn('工作树有未提交的改动。合并结果前需保持干净。',{text:'先检查并处理改动。',command:'git status'},invocation(['git',...args],result)):ok('工作树干净。',invocation(['git',...args],result));
      }},
    ];
    for(const cli of this.enabledClis()){
      const argv=resolveCommand(cli,this.workspace), name=commands[cli];
      const argvEnv=cli==='claude'?claudeEnvironment(env):env;
      const add=(id:string,label:string,run:Probe['run'])=>probes.push({id:cli+'.'+id,label,run});
      add('install','安装',()=>argv?ok('已找到可执行文件。',argv.map(redact).join('\n')):fail('找不到 '+name+' 命令。',{text:'按安装说明安装并更新 PATH。'}));
      add('version','版本',async signal=>{
        if(!argv)return skip('安装后可检查版本。');
        const result=await this.child(active=>command(argv,['--version'],tmpdir(),argvEnv,active),signal);
        const version=(result.stdout+'\n'+result.stderr).match(/\b\d+\.\d+\.\d+\b/)?.[0];
        const detail=invocation([name,'--version'],result)+'\n'+safeEvidence(result,secrets);
        if(result.code!==0||!version)return warn('无法识别 '+name+' 的版本。',{text:'在终端检查版本命令。',command:name+' --version'},detail);
        return version===verifiedVersions[cli]?ok(version+' · 已验证版本',detail):warn(version+' · 未验证。Weave 未在此版本实测，通常可用，可运行深度检测确认。',undefined,detail+'\nWeave 已验证 '+verifiedVersions[cli]+'。');
      });
      add('login','登录',async signal=>{
        if(!argv)return skip('安装后可检查登录。');
        if(cli==='antigravity')return skip('当前 agy 帮助没有非计费的登录状态命令，需深度检测确认。');
        return login(cli,await this.child(active=>command(argv,cli==='codex'?['login','status']:['auth','status'],tmpdir(),argvEnv,active),signal));
      });
      for(const [permission,label] of Object.entries(permissions))add('permission.'+permission,label,()=>argv?checkPermission(cli,permission as Permission):skip('安装后可检查权限档。'));
      add('tools','Weave 工具接入',()=>ok(cli==='antigravity'?'获准的回合命令，或最终 JSON 交付。':'MCP 接入 weave_submit、委托与消息。'));
      add('resume','会话续接',()=>ok('支持通过会话 ID 续接。'));
      add('provider','提供方配置',()=>cli==='antigravity'?na('使用 Antigravity 本机登录，无自定义提供方。'):ok(cli==='codex'?'支持 OpenAI Responses 兼容配置。':'支持 Anthropic 兼容配置。'));
    }
    for(const profile of configs){
      const config=profiles.get(profile.id);
      const id='provider.'+profile.id+'.',label=redact(profile.name);
      const url=new URL(profile.kind==='anthropic'?'v1/models':'models',profile.baseUrl.replace(/\/+$/,'')+'/');
      const loopback=isLoopbackHost(url.hostname);
      const reply=async(signal:AbortSignal)=>{
        const headers:Record<string,string>={};
        if(config?.secret){
          if(profile.kind==='anthropic'){headers['x-api-key']=config.secret;headers['anthropic-version']='2023-06-01';}
          headers.Authorization='Bearer '+config.secret;
        }
        return providerStatus(url,headers,loopback?undefined:proxyEnv,AbortSignal.any([signal,AbortSignal.timeout(5000)]));
      };
      let promise:Promise<number>|undefined;
      const response=(signal:AbortSignal)=>promise??=reply(signal);
      probes.push(
        {id:id+'key',label:label+' · 密钥',run:()=>config?.secret?ok('已保存密钥。'):
          profile.kind==='anthropic'||profile.hasSecret?fail('没有可读取的提供方密钥。',{text:'在设置中重新填写密钥。'}):warn('未设置密钥，仅适用于无需密钥的端点。')},
        {id:id+'reach',label:label+' · 端点',run:async signal=>{
          try{const code=await response(signal);return ok('端点已返回 HTTP 响应。','GET '+redact(new URL(profile.baseUrl).origin)+' /…/models → HTTP '+code);}
          catch(error){
            const timedOut=error instanceof Error&&error.name==='TimeoutError';
            const proxyHint=loopback?'回环端点使用直连。':proxyConfigured?(hasScopedProxy?'已读取本机代理设置（遵循 NO_PROXY）。':'当前 Node 版本的探测未走代理。'):'';
            return warn(timedOut?'检测未完成，可重试。':'无法确认模型列表端点可达。',{text:'检查地址、代理和网络。'},(timedOut?'端点检测超过 5 秒。':'')+proxyHint||undefined);
          }
        }},
        {id:id+'auth',label:label+' · 认证',run:async signal=>{
          if(!config?.secret)return skip('没有密钥，仅检查端点是否可达。');
          let code:number;
          try{code=await response(signal);}catch{return skip('端点未响应，无法判断认证。');}
          if([401,403].includes(code))return fail('端点拒绝了当前密钥。',{text:'确认密钥有效并有模型列表权限。'},'GET /…/models → HTTP '+code);
          if(code===200)return ok('模型列表请求未被端点拒绝。','GET /…/models → HTTP 200');
          return skip('端点返回 HTTP '+code+'，只能确认可达性，无法验证认证。');
        }},
      );
    }
    return probes;
  }

  private async runProbe({id,label,run}:Probe):Promise<Check>{
    const started=performance.now(), controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>|undefined;
    const answer=await Promise.race([
      Promise.resolve().then(()=>run(controller.signal)).catch(()=>warn('检测未完成，可重试。')),
      new Promise<Answer>(resolve=>{timer=setTimeout(()=>{
        resolve(warn('检测未完成，可重试。',{text:'检查项目电脑是否繁忙，稍后重新检测。'},'检测命令或排队超过时限。'));
        controller.abort();
      },this.timeoutMs);}),
    ]);
    clearTimeout(timer);
    return {id,label,...answer,durationMs:Math.round(performance.now()-started)};
  }

  async recheck(ids:Set<string>,checks:Check[]){
    const epoch=this.epoch;
    const changed=await Promise.all((await this.probes()).filter(probe=>ids.has(probe.id)).map(probe=>this.runProbe(probe)));
    const replacements=new Map(changed.map(check=>[check.id,check]));
    const latest=this.cached?.checks??checks;
    const next=latest.map(check=>replacements.get(check.id)??check);
    if(epoch===this.epoch)this.cached={at:Date.now(),checkedAt:new Date().toISOString(),checks:next};
    return next;
  }

  async scan(force=false,onEvent?:(event:CheckEvent)=>void):Promise<{checkedAt:string;checks:Check[]}>{
    const enabled=this.enabledClis().join(',');
    if(enabled!==this.enabledKey){
      if(this.pending){await this.pending.promise;return this.scan(force,onEvent);}
      this.enabledKey=enabled;
      this.invalidate();
    }
    if(!force&&this.cached&&Date.now()-this.cached.at<30000){
      const {checks,checkedAt}=this.cached;
      onEvent?.({type:'begin',checks:checks.map(({id,label})=>({id,label}))});
      for(const check of checks)onEvent?.({type:'check',check});
      onEvent?.({type:'end',checkedAt});
      return {checks,checkedAt};
    }
    if(!this.pending){
      const epoch=this.epoch, listeners=new Set<(event:CheckEvent)=>void>(), events:CheckEvent[]=[];
      const emit=(event:CheckEvent)=>{events.push(event);for(const listener of listeners)listener(event);};
      const promise=this.probes().then(async probes=>{
        emit({type:'begin',checks:probes.map(({id,label})=>({id,label}))});
        const checks=await Promise.all(probes.map(async ({id,label,run})=>{
          const check=await this.runProbe({id,label,run});
          emit({type:'check',check});
          return check;
        }));
        const checkedAt=new Date().toISOString();
        if(epoch===this.epoch)this.cached={at:Date.now(),checkedAt,checks};
        emit({type:'end',checkedAt});
        return {checkedAt,checks};
      }).finally(()=>{this.pending=undefined;});
      this.pending={promise,listeners,events};
    }
    const {promise,listeners,events}=this.pending;
    if(onEvent){for(const event of events)onEvent(event);listeners.add(onEvent);}
    try{return await promise;}
    finally{if(onEvent)listeners.delete(onEvent);}
  }

  async preflight(graph:Graph,snapshot?:{checks:Check[];checkedAt:string}){
    const {checks,checkedAt}=snapshot??await this.scan();
    const byId=new Map(checks.map(check=>[check.id,check]));
    const resolved=worktreeDefaults(graph,byId.get('host.head')?.status==='ok');
    const issues:(Check&{nodeId?:string})[]=validateGraph(graph).map((issue,index)=>({
      id:'graph.'+index,label:'工作流配置',status:'fail',summary:issue.message,nodeId:issue.nodeId,durationMs:0,
    }));
    const enabled=this.enabledClis();
    const profiles=new Map(this.providers.list().map(profile=>[profile.id,profile]));
    if(!graph.goal.trim())issues.push({id:'graph.goal',label:'任务目标',status:'fail',summary:'请在任务面板填写工作流目标。',durationMs:0});
    const add=(check:Check|undefined,nodeId:string,label:string)=>{
      if(check&&['warn','fail'].includes(check.status))issues.push({...check,id:nodeId+'.'+check.id,nodeId,label:label+' · '+check.label});
    };
    for(const node of resolved.nodes){
      if(node.type!=='agent')continue;
      const push=(id:string,label:string,answer:Answer)=>issues.push({id:node.id+'.'+id,label:node.name+' · '+label,nodeId:node.id,...answer,durationMs:0});
      if(!cliIds.includes(node.cli)){push('cli','执行工具',fail('请为这个节点选择 CLI。'));continue;}
      if(!enabled.includes(node.cli)){push(node.cli+'.disabled','执行工具',fail('该节点使用的 CLI 已停用。'));continue;}
      if(!node.prompt.trim())push('prompt','任务',fail('请填写此节点的任务。'));
      for(const key of ['install','version','permission.'+(node.permission??'workspace-write')])add(byId.get(node.cli+'.'+key),node.id,node.name);
      const isolation=node.permission==='full'?undefined:staticIsolationWarning(node.cli,node.permission,this.staticIsolation());
      if(isolation)push('outer-isolation','外层隔离',warn(isolation));
      if(node.providerProfile){
        const profile=profiles.get(node.providerProfile);
        if(!profile||profile.kind!==providerForCli(node.cli))push('profile','提供方',fail('提供方不存在或与此 CLI 不兼容。'));
        else for(const key of ['key','reach','auth'])add(byId.get('provider.'+profile.id+'.'+key),node.id,node.name);
      }else add(byId.get(node.cli+'.login'),node.id,node.name);
      if(node.workspace==='worktree'){
        const head=byId.get('host.head');
        if(head?.condition==='head-missing')push('worktree','隔离工作区',fail('需要有 HEAD 的 Git 项目。',{
          text:'先在 Git 仓库提交一次，或把此节点的执行工作区改为共享项目目录。',
        }));
        else add(head,node.id,node.name);
        add(byId.get('host.tmp'),node.id,node.name);
        if(node.permission!=='read-only'){
          const declared=schema(node).filter(field=>field.type==='artifact');
          const names=new Set(declared.flatMap(field=>[node.id+'.'+field.name,...(field.publish?['var.'+field.publish]:[])]));
          const forwarded=resolved.nodes.some(target=>
            target.type==='agent'&&target.inputs?.some(input=>names.has(input.source))||
            target.type==='end'&&(target.deliver&&names.has(target.deliver)||
              (!target.deliver||target.deliver==='auto')&&schema(node).length===1&&
              resolved.edges.some(edge=>edge.from===node.id&&edge.to===target.id))||
            target.type==='join'&&target.mergeArtifacts&&resolved.edges.some(edge=>edge.from===node.id&&edge.to===target.id));
          if(!declared.length||!forwarded)push('artifact-unused','Git 产物',{
            status:'warn',summary:'该隔离节点的改动未配置下游产物或结果交付。请声明 artifact 输出并传给审核或产物汇合。',
          });
        }
      }
    }
    for(const node of resolved.nodes){
      if(node.type!=='end'||!node.deliver||node.deliver==='auto')continue;
      const upstream=ancestors(resolved,node.id);
      const declared=gitDeliverySources(resolved,node.id).length>0;
      if(declared&&!upstream.some(source=>source.type==='agent'&&!source.team&&source.permission==='read-only'&&
        schema(source).some(field=>field.name==='approved'&&field.type==='boolean')))
        issues.push({id:node.id+'.artifact-review',label:node.name+' · Git 产物',nodeId:node.id,status:'fail',
          summary:'发布 Git 产物需要上游只读 Agent 审核同一个产物，并填写 approved 布尔字段。',durationMs:0});
    }
    for(const [index,item] of teamReleaseIssues(resolved,byId.get('host.head')?.status==='ok').entries()){
      issues.push({...item,id:item.nodeId+'.team-release.'+index,label:(resolved.nodes.find(node=>node.id===item.nodeId)?.name??item.nodeId)+' · Git 交付',status:'fail',durationMs:0});
    }
    for(const channel of graph.channels??[]){
      const source=graph.nodes.find(node=>node.id===channel.from);
      if(source?.type==='agent'&&source.cli==='antigravity'&&process.platform!=='linux')
        issues.push({id:'channel.'+channel.id,label:source.name+' · 通道',nodeId:source.id,status:'warn',
          summary:'Antigravity 命令工具在当前平台尚未实测，委托或消息依赖此工具。',durationMs:0});
    }
    for(const id of ['node','workspace','state','disk','memory']){
      const item=byId.get('host.'+id);
      if(item&&['warn','fail'].includes(item.status))issues.push(item);
    }
    return {checkedAt,issues,blocked:issues.some(issue=>issue.status==='fail')};
  }
}
