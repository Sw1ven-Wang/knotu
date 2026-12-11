import type { Json, KnotuEvent } from '@knotu/core';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { localDependencies } from '../cli-environment.js';
import { probeBwrap } from '../member-isolation.js';
import { requireProviderSecret } from '../providers.js';
import { HttpError } from '../store.js';
import { packet, raw, text, message, usage, blocks, object, json } from './protocol.js';
import { loginOk, loginFail } from './login.js';
import type { CliAdapterSpec } from './types.js';

function claudeEnvironment(env:NodeJS.ProcessEnv):NodeJS.ProcessEnv {
  const path=localDependencies();
  if(process.platform!=='linux'||!existsSync(join(path,'socat')))return env;
  return {...env,PATH:[env.PATH,path].filter(Boolean).join(delimiter)};
}

function claudeSandbox(env:NodeJS.ProcessEnv=claudeEnvironment(process.env), platform=process.platform) {
  const executable=(path:string)=>{
    try{accessSync(path,constants.X_OK);return statSync(path).isFile();}catch{return false;}
  };
  if(platform==='linux'){
    const folders=(env.PATH??'').split(delimiter).filter(path=>isAbsolute(path));
    const missing=['bwrap','socat'].filter(name=>!folders.some(folder=>executable(join(folder,name))));
    const installCommand=missing.length?'sudo apt install '+missing.map(name=>name==='bwrap'?'bubblewrap':name).join(' '):undefined;
    const outer=probeBwrap(env,platform).outer;
    return {available:missing.length===0&&!!outer,missing,installCommand,reason:installCommand?
      'Claude 沙箱缺少 '+missing.join('、')+'。Debian/Ubuntu 可运行 '+installCommand+'。也可显式选择无终端沙箱的工作区权限。':outer?null:'无法启动 Bubblewrap mount namespace。'};
  }
  const available=platform==='darwin'&&executable('/usr/bin/sandbox-exec');
  return {available,missing:[],installCommand:undefined,reason:available?null:'当前系统没有可用的 Claude 终端沙箱。可显式选择无终端沙箱的工作区权限。'};
}

function helperCommand(path: string): string {
  const code = "process.stdout.write(require('node:fs').readFileSync(Buffer.from(process.argv[1],'base64url').toString('utf8')))";
  const encoded = Buffer.from(path).toString('base64url');
  if (process.platform === 'win32') {
    if (/[%"!\r\n]/.test(process.execPath)) throw new HttpError(422, '当前 Node 路径无法安全启动 Claude 密钥助手。');
    return '"' + process.execPath + '" -e "' + code + '" ' + encoded;
  }
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  return quote(process.execPath) + ' -e ' + quote(code) + ' ' + encoded;
}

export const claude: CliAdapterSpec = {
  command:'claude', label:'Claude Code', verifiedVersion:'2.1.326',
  npm:{name:'@anthropic-ai/claude-code',entry:'@anthropic-ai/claude-code/cli.js'},
  resumeCommand:'claude --resume ', mcp:true, streamJson:true, providerKind:'anthropic',
  providerSummary:'支持 Anthropic 兼容配置。',
  restrictedProject:'settings',
  environment:claudeEnvironment, sandbox:claudeSandbox, readDeny:true, privateProviderKey:true, reviewInCheckout:true,
  nestedWriteIssue:{static:'外层隔离不可用：Claude 工作区写入需要嵌套命名空间。',member:'Claude 可写成员需要支持嵌套挂载命名空间。'},
  extraHomeBins:['.antigravity/bin'],
  homeConfigVariable:'CLAUDE_CONFIG_DIR',
  writableHome:['.claude/projects','.claude/sessions','.claude/session-env','.claude/cache','.claude/paste-cache','.claude/transcripts'],
  schema:{flag:'--json-schema',helpArgs:['--help'],inline:true},
  planningEnvelope:()=>true,
  login:{args:['auth','status'],parse(result,detail){
    try{
      const status=JSON.parse(result.stdout);
      if(status.loggedIn===true&&result.code===0){
        const method:Record<string,string>={'claude.ai':'Claude 账号',claudeai:'Claude 账号',oauth:'OAuth',api_key:'API 密钥',bedrock:'Amazon Bedrock',vertex:'Google Vertex'};
        const subscriptions=new Map([['pro','Pro'],['max','Max'],['team','Team'],['enterprise','Enterprise'],['free','Free']]);
        const subscription=subscriptions.get(String(status.subscriptionType).toLowerCase());
        const name=Object.hasOwn(method,String(status.authMethod))?method[String(status.authMethod)]:'本机认证';
        return loginOk('已登录（'+name+(subscription?' · '+subscription+' 订阅':'')+'）。',detail);
      }
      if(status.loggedIn===false)return loginFail('Claude Code 尚未登录。',{text:'登录后重新检测。',command:'claude auth login'},detail);
    }catch{ /* Unknown CLI response. */ }
  }},
  providerArgs(profile,model,secretPath,{args,env}){
    requireProviderSecret(profile.kind, profile.secret);
    if (!secretPath) throw new HttpError(422,'无法准备 Anthropic 提供方密钥助手。');
    const settingsEnv = {
      ANTHROPIC_BASE_URL: profile.baseUrl,
      ANTHROPIC_MODEL: model || profile.model,
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_AUTH_TOKEN: '',
      CLAUDE_CODE_OAUTH_TOKEN: '',
    };
    args.push('--settings',JSON.stringify({apiKeyHelper:helperCommand(secretPath),env:settingsEnv}));
    env.CLAUDE_CODE_OAUTH_TOKEN = undefined;
    env.CLAUDE_CODE_USE_BEDROCK = undefined;
    env.CLAUDE_CODE_USE_VERTEX = undefined;
    env.CLAUDE_CODE_USE_FOUNDRY = undefined;
    env.ANTHROPIC_CUSTOM_HEADERS = undefined;
    env.ANTHROPIC_BASE_URL = profile.baseUrl;
    env.ANTHROPIC_API_KEY = undefined;
    env.ANTHROPIC_API_KEY_FD = undefined;
    env.ANTHROPIC_AUTH_TOKEN_FD = undefined;
    env.ANTHROPIC_AUTH_TOKEN = undefined;
    if (model || profile.model) env.ANTHROPIC_MODEL = model || profile.model;
  },
  async prepareLaunch(options,temp,planning,provider){
    const secret = options.profile?.secret;
    let secretPath: string | undefined;
    if (options.profile?.kind==='anthropic' && secret?.trim()) {
      if (!options.turnDirectory) throw Error('未配置回合私有目录。');
      secretPath = join(options.turnDirectory,'api-key');
      await writeFile(secretPath,secret,{mode:0o600,flag:'wx'});
    }
    const launch=provider(secretPath), mcpArgs:string[]=[];
    const index=launch.args.indexOf('--settings');
    const settings=index<0?{}:JSON.parse(launch.args[index+1]);
    if(planning||options.permission==='read-only'||options.projectConfigRestricted||options.reviewTests)settings.disableAllHooks=true;
    if(!planning&&options.permission!=='full'){
      const sandbox=(options.permission??'workspace-write')==='workspace-write';
      settings.sandbox=sandbox?{enabled:true,failIfUnavailable:true,autoAllowBashIfSandboxed:true,allowUnsandboxedCommands:false,
        filesystem:{denyRead:options.denyRead??[],denyWrite:options.denyWrite??[],allowWrite:[]}}:{enabled:false};
      const permissionRules=(paths:string[],tools:string[])=>paths.flatMap(path=>{
        const target='//'+path.replaceAll('\\','/').replace(/^\/+/, '');
        return tools.flatMap(tool=>[target,target+'/**'].map(rule=>tool+'('+rule+')'));
      });
      const deny=[
        ...permissionRules(options.denyRead??[],['Read','Edit','Write','MultiEdit','Glob','Grep']),
        ...permissionRules(options.denyWrite??[],['Edit','Write','MultiEdit']),
      ];
      if(deny.length)settings.permissions={deny:[...new Set(deny)]};
    }
    const settingsArg=join(temp,'claude-settings.json');
    const settingsJson=JSON.stringify(settings);
    if(Buffer.byteLength(settingsJson)>2*1024*1024)
      throw new HttpError(422,'Claude Code 的回合设置超过 2 MiB，已阻止启动。请检查工作区路径及隔离设置。');
    await writeFile(settingsArg,settingsJson,{mode:0o600,flag:'wx'});
    if(index<0)launch.args.push('--settings',settingsArg);
    else launch.args[index+1]=settingsArg;
    if((options.projectConfigRestricted||options.reviewTests)&&!planning&&options.permission!=='read-only'){
      mcpArgs.push('--setting-sources','user','--strict-mcp-config');
      if(!options.mcp)mcpArgs.push('--mcp-config','{"mcpServers":{}}');
    }
    if(options.mcp){
      if(!options.turnDirectory)throw Error('未配置回合私有目录。');
      const config=join(options.turnDirectory,'mcp.json');
      await writeFile(config,JSON.stringify({mcpServers:{knotu:options.mcp}}),{mode:0o600,flag:'wx'});
      mcpArgs.push('--mcp-config',config,'--allowedTools','mcp__knotu__*');
    }
    return {launch,mcpArgs};
  },
  invocation(prompt,_output,planning,sessionId,modelArgs,permission,mcpArgs){
    const limits = planning ? ['--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--no-session-persistence']
      : permission==='full'?['--dangerously-skip-permissions']
      : permission==='read-only'?['--permission-mode','dontAsk','--tools','Read,Glob,Grep,LS']
      : permission==='workspace-write-no-shell'?['--permission-mode','acceptEdits','--tools','Read,Glob,Grep,LS,Edit,Write,MultiEdit']
      : ['--permission-mode','acceptEdits'];
    if(planning||permission==='read-only'){
      limits.push('--setting-sources','user');
      if(!planning){
        limits.push('--strict-mcp-config');
        if(!mcpArgs.length)limits.push('--mcp-config','{"mcpServers":{}}');
      }
    }
    const mode = planning ? ['--output-format', 'json'] : ['--output-format', 'stream-json', '--verbose',
      ...(sessionId ? ['--resume', sessionId] : ['--session-id', randomUUID()])];
    return { args: ['-p', ...limits, ...mode, ...mcpArgs, ...modelArgs, '--input-format', 'text'], input: prompt };
  },
  readAnswer(stdout){
    const packet = object(json(stdout));
    const subtype=typeof packet?.subtype==='string'?packet.subtype:'';
    if(packet?.is_error||subtype.startsWith('error_')){
      const detail=[subtype,packet?.result,...(Array.isArray(packet?.errors)?packet.errors:[])].filter(Boolean)
        .map(value=>typeof value==='string'?value:JSON.stringify(value)).join(' ');
      throw Error(detail.slice(0,1500)||'Claude Code 执行失败。');
    }
    return packet?.structured_output ?? packet?.result;
  },
  normalize(value){
    const event=packet(value);
    if (event.type === 'system' && event.subtype === 'init' && text(event.session_id)) {
      return { events: [{ kind: 'session', cliSessionId: text(event.session_id) }] };
    }
    if (event.type === 'assistant' || event.type === 'user') {
      const events: KnotuEvent[] = [];
      let answer: string | undefined;
      for (const block of blocks(packet(event.message).content)) {
        if (block.type === 'text' && event.type === 'assistant') {
          events.push(message(block.text));
          answer = (answer ?? '') + text(block.text);
        } else if (block.type === 'thinking') events.push({ kind: 'reasoning', text: text(block.thinking) });
        else if (block.type === 'tool_use') {
          const name = text(block.name), input = (block.input ?? null) as Json;
          events.push({ kind: 'tool_call', name, id: text(block.id), input });
          if (name === 'Bash') events.push({ kind: 'command', command: text(packet(input).command) });
        } else if (block.type === 'tool_result') {
          events.push({ kind: 'tool_result', id: text(block.tool_use_id), output: (block.content ?? null) as Json });
        } else events.push(raw(block));
      }
      return { events: events.length ? events : [raw(event)], answer };
    }
    if (event.type === 'result') {
      const failure = event.is_error ? text(event.result) || 'Claude Code 回合失败。' : undefined;
      const byModel=Object.entries(packet(event.model_usage_since_last_result));
      const usages=byModel.length?byModel.map(([model,counters])=>usage(false,counters,model)):[usage(false,event.usage)];
      return { events: [...(failure ? [{ kind: 'error' as const, text: failure }] : []), ...usages, { kind: 'turn_end', ok: !failure }],
        answer: event.structured_output ?? event.result, failure };
    }
    return {events:[raw(value)]};
  },
};
