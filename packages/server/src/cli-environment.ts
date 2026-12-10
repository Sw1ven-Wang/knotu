import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export const localDependencies=()=>join(homedir(),'.local','opt','weave-deps','bin');
export function claudeEnvironment(env:NodeJS.ProcessEnv):NodeJS.ProcessEnv {
  const path=localDependencies();
  if(process.platform!=='linux'||!existsSync(join(path,'socat')))return env;
  return {...env,PATH:[env.PATH,path].filter(Boolean).join(delimiter)};
}

// Child tools need the user's ordinary environment, but must not register with the parent agent.
const parentSession = /^(?:ORCA_|CLAUDECODE$|CLAUDE_PID$|CLAUDE_SESSION(?:_|$)|CLAUDE_CODE_(?:SESSION(?:_|$)|MESSAGING(?:_|$)|CHILD_SESSION(?:_|$)|ENTRYPOINT$|EMIT_SESSION_STATE_EVENTS$|EXECPATH$|PLUGIN_DIRS$|SSE_PORT$|PARENT_SESSION(?:_|$)|IPC(?:_|$))|ENABLE_IDE_INTEGRATION$|CLAUDE_EFFORT$|AI_AGENT$|CODEX_.*(?:SESSION|THREAD)|WEAVE_.*(?:TOKEN|AUTH))/i;

export function cliEnvironment(base: NodeJS.ProcessEnv, injected: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const keyName = (key: string) => process.platform === 'win32' ? key.toUpperCase() : key;
  const env = Object.fromEntries(Object.entries(base)
    .filter(([key]) => !parentSession.test(key) && !/^WEAVE_/i.test(key))
    .map(([key, value]) => [keyName(key),value]));
  for (const [key,value] of Object.entries(injected)) {
    if (parentSession.test(key)) continue;
    if (value === undefined) delete env[keyName(key)];
    else env[keyName(key)] = value;
  }
  return env;
}

export function redactSecrets<T>(value: T, secrets: string[]): T {
  const scrub = (item: unknown): unknown => {
    if (typeof item === 'string') {
      return secrets.reduce((result, secret) => secret ? result.replaceAll(secret, '[已隐藏]') : result, item);
    }
    if (Array.isArray(item)) return item.map(scrub);
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([key, value]) => [scrub(key), scrub(value)]));
    return item;
  };
  return scrub(value) as T;
}

export function planningExcerpt(value: string, maxBytes: number) {
  const safe = value
    .replace(/\bBearer\s+[^\s"'\\,;]+/gi,'Bearer [已隐藏]')
    .replace(/\b(?:sk-(?:proj-)?|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{12,}/g,'[已隐藏]')
    .replace(/(["']?(?:api[-_ ]?key|authorization|access[-_ ]?token|password|secret)["']?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}]+)/gi,'$1[已隐藏]');
  const bytes = Buffer.from(safe);
  return { text:new TextDecoder().decode(bytes.subarray(0,maxBytes),{stream:true}),truncated:bytes.length>maxBytes };
}

export function redactObservability<T>(value:T,secrets:string[]):T {
  const escaped=secrets.flatMap(secret=>secret?[secret,JSON.stringify(secret).slice(1,-1)]:[]).filter(Boolean).sort((a,b)=>b.length-a.length);
  const visit=(value:unknown):unknown=>{
    if(typeof value==='string')return planningExcerpt(redactSecrets(value,escaped),Infinity).text;
    if(Array.isArray(value))return value.map(visit);
    if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[visit(key),visit(item)]));
    return value;
  };
  return visit(value) as T;
}
