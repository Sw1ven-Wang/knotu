import type { Json } from '@weave/core';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { lstat, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { packet, raw, text, message, usage, resultLimit } from './protocol.js';
import { loginOk, loginFail } from './login.js';
import type { CliAdapterSpec } from './types.js';

async function prepareReadOnlyState(sqliteRoot:string,temp:string){
  await mkdir(sqliteRoot,{recursive:true,mode:0o700});
  if(await realpath(sqliteRoot)!==sqliteRoot)throw Error('Codex 私有运行状态目录不可重定向。');
  const root=resolve(process.env.CODEX_HOME??join(homedir(),'.codex'));
  await mkdir(root,{recursive:true,mode:0o700});
  const installation=join(await realpath(root),'installation_id');
  const scopedId=join(sqliteRoot,'installation-id');
  const prepare=async(path:string)=>{
    try{await writeFile(path,randomUUID(),{flag:'wx',mode:0o600});}
    catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
    if(!(await lstat(path)).isFile())throw Error('Codex 安装标识不是普通文件。');
  };
  await prepare(installation);
  await prepare(scopedId);
  if((await lstat(scopedId)).size>128)throw Error('Codex 私有安装标识过长。');
  const copy=join(temp,'codex-installation-id');
  await writeFile(copy,await readFile(scopedId),{flag:'wx',mode:0o600});
  // The CLI opens its installation ID read/write even on an ephemeral turn.
  return {mounts:['--bind',sqliteRoot,sqliteRoot,'--bind',copy,installation],env:{CODEX_SQLITE_HOME:sqliteRoot}};
}

export const codex: CliAdapterSpec = {
  command:'codex', label:'Codex CLI', verifiedVersion:'0.172.0',
  npm:{name:'@openai/codex',entry:'@openai/codex/bin/codex.js'},
  restrictedProject:'neutral',
  resumeCommand:'codex resume ', mcp:true, streamJson:true, providerKind:'openai',
  providerSummary:'支持 OpenAI Responses 兼容配置。',
  extraHomeBins:['.antigravity/bin'],
  writableHome:['.codex/sessions','.codex/tmp','.codex/log','.codex/cache','.codex/thread-writer-locks'],
  schema:{flag:'--output-schema',helpArgs:['exec','--help'],inline:false},
  isolatedState:{directory:'codex-readonly',prepare:prepareReadOnlyState},
  login:{args:['login','status'],parse(result,detail){
    const output=result.stdout+'\n'+result.stderr;
    if(/not logged in|not authenticated/i.test(output))return loginFail('Codex 尚未登录。',{text:'登录后重新检测。',command:'codex login'},detail);
    if(result.code===0&&/logged in/i.test(output))return loginOk('已登录（'+(/chatgpt/i.test(output)?'ChatGPT':/api key/i.test(output)?'API 密钥':'本机认证')+'）。',detail);
  }},
  providerArgs(profile,_model,_secretPath,{args,env}){
    args.push('-c', 'model_provider="weave"', '-c', 'model_providers.weave.name="Weave provider"',
      '-c', 'model_providers.weave.base_url=' + JSON.stringify(profile.baseUrl), '-c', 'model_providers.weave.wire_api="responses"',
      '-c', 'model_providers.weave.requires_openai_auth=false');
    env.OPENAI_API_KEY = undefined;
    env.CODEX_API_KEY = undefined;
    if (profile.secret) {
      env.WEAVE_PROVIDER_API_KEY = profile.secret;
      args.push('-c', 'model_providers.weave.env_key="WEAVE_PROVIDER_API_KEY"',
        '-c', 'shell_environment_policy.exclude=["WEAVE_PROVIDER_API_KEY"]');
    }
  },
  async prepareLaunch(options,_temp,_planning,provider){
    const launch=provider(), mcpArgs:string[]=[];
    if(options.projectConfigRestricted){
      mcpArgs.push('--disable','hooks','--disable','apps','--disable','plugins','--ignore-rules','-c','mcp_servers={}');
      if(options.permission!=='read-only')mcpArgs.push('--add-dir',options.cwd);
    }
    if(options.reviewTests&&!options.projectConfigRestricted)mcpArgs.push('--add-dir',options.cwd);
    if(options.mcp){
      mcpArgs.push('-c','mcp_servers.weave.command='+JSON.stringify(options.mcp.command),
        '-c','mcp_servers.weave.args='+JSON.stringify(options.mcp.args),
        '-c','mcp_servers.weave.default_tools_approval_mode="approve"');
    }
    return {launch,mcpArgs};
  },
  invocation(prompt,output,planning,sessionId,modelArgs,permission,mcpArgs,trustedReview){
    const limits = planning ? ['--sandbox', 'read-only', '--ephemeral', '--disable', 'shell_tool', '-c', 'mcp_servers={}',
      '-c', 'web_search="disabled"', '--disable', 'apps', '--disable', 'plugins']
      : permission==='full'?['--dangerously-bypass-approvals-and-sandbox']
      : ['-c','sandbox_mode='+JSON.stringify(permission),'-c','approval_policy="never"',
        ...(permission==='workspace-write'?['-c','sandbox_workspace_write.network_access=false']:[])];
    if(trustedReview||planning)limits.push('--disable','hooks');
    if(trustedReview&&!planning)limits.push('--disable','apps','--disable','plugins','-c','mcp_servers={}');
    const base = planning ? [...limits, '--json', '--color', 'never', '--output-last-message', output]
      : sessionId ? [...limits,'--json'] : [...limits,'--json', '--color', 'never'];
    return { args: ['exec', ...(sessionId ? ['resume', sessionId] : []), ...base, ...mcpArgs, ...modelArgs, '--skip-git-repo-check', '-'], input: prompt };
  },
  async readAnswer(_stdout,messageFile){
    const info = await stat(messageFile).catch(() => null);
    if (!info?.isFile() || info.size > resultLimit) throw Error('Codex 未写入有效的最终答复。');
    return await readFile(messageFile, 'utf8');
  },
  normalize(value){
    const event=packet(value);
    if (event.type === 'thread.started' && text(event.thread_id)) return { events: [{ kind: 'session', cliSessionId: text(event.thread_id) }] };
    if (event.type === 'turn.completed') return { events: [usage(true,event.usage,text(event.model)||undefined), { kind: 'turn_end', ok: true }] };
    if (event.type === 'turn.failed' || event.type === 'error') {
      const failure = text(packet(event.error).message ?? event.message) || 'Codex 回合失败。';
      return { events: [{ kind: 'error', text: failure }, ...(event.type === 'turn.failed' ? [{ kind: 'turn_end' as const, ok: false }] : [])],
        ...(event.type === 'turn.failed' ? { failure } : {}) };
    }
    const item = packet(event.item);
    if (event.type === 'item.completed') {
      if (item.type === 'agent_message') return { events: [message(item.text)], answer: item.text };
      if (item.type === 'reasoning') return { events: [{ kind: 'reasoning', text: text(item.text) }] };
      if (item.type === 'command_execution') return { events: [{ kind: 'command', command: text(item.command),
        output: text(item.aggregated_output), exitCode: typeof item.exit_code === 'number' ? item.exit_code : undefined }] };
      if (item.type === 'file_change') return { events: [{ kind: 'file_change', changes: (item.changes ?? []) as Json }] };
      if (item.type === 'mcp_tool_call') return { events: [
        { kind: 'tool_call', name: [item.server, item.tool].filter(Boolean).join('.'), input: (item.arguments ?? null) as Json },
        { kind: 'tool_result', id: text(item.id), output: (item.result ?? item.error ?? null) as Json },
      ] };
    }
    return {events:[raw(value)]};
  },
};
