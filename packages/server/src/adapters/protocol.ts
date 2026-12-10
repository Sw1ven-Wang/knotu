import type { Json, WeaveEvent } from '@weave/core';

export const resultLimit = 2 * 1024 * 1024;

export function json(text: string): unknown {
  return JSON.parse(text.replace(/^\uFEFF/, ''), (_key, value: unknown) => {
    if (typeof value === 'number' && !Number.isFinite(value)) throw Error('JSON 数字超出范围。');
    return value;
  });
}
export function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
type Packet = Record<string, unknown>;
export const packet = (value: unknown): Packet => value && typeof value === 'object' && !Array.isArray(value) ? value as Packet : {};
export const text = (value: unknown) => typeof value === 'string' ? value : '';
export const blocks = (value: unknown) => Array.isArray(value) ? value.map(packet) : [];
export const raw = (value: unknown): WeaveEvent => ({ kind: 'raw', value: value as Json });
export const message = (value: unknown): WeaveEvent => ({ kind: 'message', text: text(value) });
export function usage(cumulative:boolean,value: unknown,model?:string): Extract<WeaveEvent,{kind:'usage'}> {
  const v = packet(value);
  const number = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value)&&value>=0 ? value : undefined;
  const input=number(v.input_tokens??v.input??v.inputTokens);
  const cached=number(v.cached_input_tokens??v.cache_read_input_tokens??v.cache_read_tokens??v.cacheReadInputTokens);
  const cacheWrite=number(v.cache_creation_input_tokens??v.cache_write_input_tokens??v.cache_write_tokens??v.cacheCreationInputTokens);
  return {kind:'usage',input,output:number(v.output_tokens??v.output??v.outputTokens),cached,
    uncached:input===undefined?undefined:!cumulative?input:Math.max(0,input-(cached??0)-(cacheWrite??0)),
    cacheWrite,thinking:number(v.reasoning_output_tokens??v.thinking_tokens??v.thinkingTokens??packet(v.output_tokens_details).thinking_tokens),
    cumulative,model};
}

