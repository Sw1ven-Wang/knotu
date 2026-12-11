import type { Json } from '@knotu/core';
import { join } from 'node:path';
import { packet, raw, text, message, usage, object, json } from './protocol.js';
import type { CliAdapterSpec } from './types.js';

export const antigravity: CliAdapterSpec = {
  command:'agy', label:'Antigravity', verifiedVersion:'1.5.27',
  restrictedProject:'read-only',
  resumeCommand:'agy --conversation ', mcp:false, streamJson:true,
  providerSummary:'使用 Antigravity 本机登录，无自定义提供方。',
  windowsPath:path=>join(path,'agy','bin','agy.exe'),
  extraHomeBins:['.antigravity/bin'],
  writableHome:['.gemini/antigravity-cli/conversations','.gemini/antigravity-cli/cache','.gemini/antigravity-cli/log'],
  channelWarning:'Antigravity 命令工具在当前平台尚未实测，委托或消息依赖此工具。',
  schema:{flag:'--json-schema',helpArgs:['--help'],inline:false},
  planningEnvelope(line){
    if(!line.includes('"result"'))return false;
    try{return object(json(line))?.event==='result';}catch{return false;}
  },
  fragmentKey(value){
    const event=packet(value);
    if(event.event!=='step_update')return undefined;
    const step=packet(event.step_update);
    return String(step.step_index??step.step_id??step.id??event.step_id??'');
  },
  login:{manualCommand:'agy',summary:'当前 agy 帮助没有非计费的登录状态命令，需深度检测确认。'},
  async prepareLaunch(options,_temp,planning,provider){
    const launch=provider(), mcpArgs:string[]=[];
    if(options.reviewTests)mcpArgs.push('--add-dir',options.cwd);
    if(options.projectConfigRestricted&&!options.trustedReview)mcpArgs.push('--disable-slash-commands');
    if(!planning){
      const settings:Record<string,unknown>={};
      if(options.permission==='full')settings.enableTerminalSandbox=false;
      else if(options.permission!=='read-only')settings.toolPermission='proceed-in-sandbox';
      if(options.toolRule)settings.permissions={allow:[options.toolRule]};
      if(Object.keys(settings).length)launch.args.push('--settings',JSON.stringify(settings));
    }
    return {launch,mcpArgs};
  },
  invocation(prompt,_output,planning,sessionId,modelArgs,permission,mcpArgs,trustedReview){
    const limits = planning ? ['--mode', 'plan', '--sandbox', '--disable-slash-commands']
      : permission==='full'?['--dangerously-skip-permissions']
      : ['--mode',permission==='read-only'?'plan':'accept-edits','--sandbox'];
    if(trustedReview&&!planning)limits.push('--disable-slash-commands');
    return { args: [...limits, ...(sessionId ? ['--conversation', sessionId] : []), ...mcpArgs, ...modelArgs, '--input-format', 'stream-json', '--output-format', 'stream-json'],
      input: JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n' };
  },
  readAnswer(stdout){
    let result: Record<string, unknown> | undefined;
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const event = object(json(line));
      if (event?.event === 'result') result = object(event.result);
    }
    if(result?.status!=='SUCCESS'){
      const detail=result?.error;
      throw Error((typeof detail==='string'?detail:detail?JSON.stringify(detail):'Antigravity 未返回成功结果。').slice(0,1500));
    }
    return result.structured_output ?? result.response;
  },
  normalize(value){
    const event=packet(value);
    if (event.event === 'init' && text(event.conversation_id)) return { events: [{ kind: 'session', cliSessionId: text(event.conversation_id) }] };
    const action=event.event==='step_update'?packet(event.step_update):event;
    const kind=text(action.step_type??event.event).toLowerCase().replace(/-/g,'_');
    if(/^(?:file_change|file_edit|edit_file|write_file)(?:_|$)/.test(kind))
      return {events:[{kind:'file_change',changes:(action.changes??action) as Json}]};
    if(/^(?:command|terminal_command|command_execution)(?:_|$)/.test(kind))
      return {events:[{kind:'command',command:text(action.command??packet(action.input).command)}]};
    if(/^(?:tool_call|tool_use|tool_execution)(?:_|$)/.test(kind))
      return {events:[{kind:'tool_call',name:text(action.name??action.tool_name),input:(action.input??action.arguments??null) as Json}]};
    if (event.event === 'step_update') {
      const step = packet(event.step_update), delta = text(step.text_delta);
      if (delta && /think|reason|thought/i.test(text(step.step_type))) return { events: [{ kind: 'reasoning', text: delta }] };
      if (delta && /response|assistant/i.test(text(step.step_type))) return { events: [message(delta)] };
      if(!delta&&/thought|think|reason|response|assistant|user_input|system_message/i.test(text(step.step_type)))return {events:[]};
    }
    if (event.event === 'result') {
      const result = packet(event.result), failure = result.status === 'SUCCESS' ? undefined : text(result.error) || 'Antigravity 回合失败。';
      const id = text(result.conversation_id ?? result.conversationId ?? event.conversation_id);
      return { events: [...(id ? [{ kind: 'session' as const, cliSessionId: id }] : []),
        ...(failure ? [{ kind: 'error' as const, text: failure }] : []), usage(true,result.usage,text(result.model)||undefined), { kind: 'turn_end', ok: !failure }],
        answer: result.structured_output ?? result.response, failure };
    }
    if (event.event === 'message' && text(packet(event.message).content)) return { events: [message(packet(event.message).content)] };
    return {events:[raw(value)]};
  },
};
