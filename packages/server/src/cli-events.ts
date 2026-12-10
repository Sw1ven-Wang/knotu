import type { Cli, Json, WeaveEvent } from '@weave/core';

type Packet = Record<string, unknown>;
export const packet = (value: unknown): Packet => value && typeof value === 'object' && !Array.isArray(value) ? value as Packet : {};
const text = (value: unknown) => typeof value === 'string' ? value : '';
const blocks = (value: unknown) => Array.isArray(value) ? value.map(packet) : [];
const raw = (value: unknown): WeaveEvent => ({ kind: 'raw', value: value as Json });
const message = (value: unknown): WeaveEvent => ({ kind: 'message', text: text(value) });
function usage(cli:Cli,value: unknown,model?:string): Extract<WeaveEvent,{kind:'usage'}> {
  const v = packet(value);
  const number = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value)&&value>=0 ? value : undefined;
  const input=number(v.input_tokens??v.input??v.inputTokens);
  const cached=number(v.cached_input_tokens??v.cache_read_input_tokens??v.cache_read_tokens??v.cacheReadInputTokens);
  const cacheWrite=number(v.cache_creation_input_tokens??v.cache_write_input_tokens??v.cache_write_tokens??v.cacheCreationInputTokens);
  return {kind:'usage',input,output:number(v.output_tokens??v.output??v.outputTokens),cached,
    uncached:input===undefined?undefined:cli==='claude'?input:Math.max(0,input-(cached??0)-(cacheWrite??0)),
    cacheWrite,thinking:number(v.reasoning_output_tokens??v.thinking_tokens??v.thinkingTokens??packet(v.output_tokens_details).thinking_tokens),
    cumulative:cli!=='claude',model};
}

export function normalizeEvent(cli: Cli, value: unknown): { events: WeaveEvent[]; answer?: unknown; failure?: string } {
  const event = packet(value);
  if (cli === 'codex') {
    if (event.type === 'thread.started' && text(event.thread_id)) return { events: [{ kind: 'session', cliSessionId: text(event.thread_id) }] };
    if (event.type === 'turn.completed') return { events: [usage(cli,event.usage,text(event.model)||undefined), { kind: 'turn_end', ok: true }] };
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
  } else if (cli === 'claude') {
    if (event.type === 'system' && event.subtype === 'init' && text(event.session_id)) {
      return { events: [{ kind: 'session', cliSessionId: text(event.session_id) }] };
    }
    if (event.type === 'assistant' || event.type === 'user') {
      const events: WeaveEvent[] = [];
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
      const usages=byModel.length?byModel.map(([model,counters])=>usage(cli,counters,model)):[usage(cli,event.usage)];
      return { events: [...(failure ? [{ kind: 'error' as const, text: failure }] : []), ...usages, { kind: 'turn_end', ok: !failure }],
        answer: event.structured_output ?? event.result, failure };
    }
  } else {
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
        ...(failure ? [{ kind: 'error' as const, text: failure }] : []), usage(cli,result.usage,text(result.model)||undefined), { kind: 'turn_end', ok: !failure }],
        answer: result.structured_output ?? result.response, failure };
    }
    if (event.event === 'message' && text(packet(event.message).content)) return { events: [message(packet(event.message).content)] };
  }
  return { events: [raw(value)] };
}


/** Join adjacent Antigravity text deltas before they consume Weave event slots. */
export function streamEvents(cli:Cli){
  let pending:{id:string;kind:'message'|'reasoning';text:string}|undefined;
  const flush=():WeaveEvent[]=>{
    if(!pending)return [];
    const {kind,text}=pending;
    pending=undefined;
    return [{kind,text}];
  };
  return {
    flush,
    accept(value:unknown):ReturnType<typeof normalizeEvent>{
      const normalized=normalizeEvent(cli,value);
      const event=packet(value), step=packet(event.step_update), fragment=normalized.events[0];
      if(cli==='antigravity'&&event.event==='step_update'&&normalized.events.length===1&&
        (fragment.kind==='message'||fragment.kind==='reasoning')){
        const id=String(step.step_index??step.step_id??step.id??event.step_id??'');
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
