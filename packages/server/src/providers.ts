import { isIPv4 } from 'node:net';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { validModelId } from './model-id.js';
import type { Cli } from '@weave/core';
import { HttpError, Store } from './store.js';

export type ProviderKind = 'anthropic' | 'openai';
export type ProviderConfig = { kind: ProviderKind; baseUrl: string; model: string; secret?: string };
type ProviderRow = { id: string; name: string; kind: ProviderKind; base_url: string; model: string; secret_ref: string | null };
export function isLoopbackHost(hostname:string):boolean {
  return hostname==='localhost'||hostname==='localhost.'||hostname==='[::1]'||
    (isIPv4(hostname)&&hostname.startsWith('127.'));
}
export const providerForCli = (cli: Cli) => cli === 'codex' ? 'openai' : cli === 'claude' ? 'anthropic' : undefined;
const visible = (row: ProviderRow) => ({ id: row.id, name: row.name, kind: row.kind, baseUrl: row.base_url, model: row.model, hasSecret: Boolean(row.secret_ref) });

export class Providers {
  private observedSecrets?:string[];
  constructor(private store: Store, readonly directory: string) {}
  allSecrets(){
    return this.observedSecrets??=this.store.db.prepare('SELECT secret_ref FROM provider_profiles WHERE secret_ref IS NOT NULL').all()
      .flatMap(row=>{try{return [readFileSync(join(this.directory,String(row.secret_ref)),'utf8')];}catch{return [];}});
  }
  list() { return (this.store.db.prepare('SELECT * FROM provider_profiles ORDER BY name,id').all() as ProviderRow[]).map(visible); }
  private row(id: string): ProviderRow {
    const row = this.store.db.prepare('SELECT * FROM provider_profiles WHERE id=?').get(id) as ProviderRow | undefined;
    if (!row) throw new HttpError(404, '提供方配置不存在。');
    return row;
  }
  load(id: string, cli: Cli): ProviderConfig {
    const row = this.row(id);
    if (row.kind !== providerForCli(cli)) throw new HttpError(422, '所选 CLI 不支持此提供方。');
    let secret: string | undefined;
    if (row.secret_ref) {
      try { secret = readFileSync(join(this.directory, row.secret_ref), 'utf8'); }
      catch { throw new HttpError(422, '无法读取提供方密钥，请重新设置。'); }
    }
    requireProviderSecret(row.kind, secret);
    return { kind: row.kind, baseUrl: row.base_url, model: row.model, secret };
  }
  private removeSecret(ref: string | null) {
    if (!ref) return;
    try { unlinkSync(join(this.directory, ref)); }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
  }
  save(data: Record<string, unknown>, id?: string) {
    const previous = id && this.row(id), { name, kind, baseUrl, model, secret } = data;
    if (typeof name !== 'string' || !name.trim() || name.length > 100 || (kind !== 'openai' && kind !== 'anthropic') ||
      !validModelId(model) || typeof baseUrl !== 'string' || baseUrl.length > 2048 ||
      (secret !== undefined && (typeof secret !== 'string' || secret.length > 4096 || /[\r\n\0]/.test(secret)))) {
      throw new HttpError(400, '提供方名称、类型、模型或密钥无效。');
    }
    let url: URL;
    try { url = new URL(baseUrl); }
    catch { throw new HttpError(400, '提供方地址无效。'); }
    if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname)))) {
      throw new HttpError(400, '提供方使用 HTTPS 地址，本机服务可使用 HTTP。地址不能包含凭据、查询参数或片段。');
    }
    if(previous&&previous.secret_ref&&secret===undefined&&
      (previous.kind!==kind||new URL(previous.base_url).origin!==url.origin))
      throw new HttpError(422,'接口类型或地址来源已更改，请重新填写密钥，或明确移除旧密钥。');
    const old = previous ? previous.secret_ref : null, replacement = typeof secret === 'string' && secret ? randomUUID() : null;
    const reference = secret === undefined ? old : replacement, profileId = id ?? randomUUID();
    if (replacement) {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') chmodSync(this.directory, 0o700);
      writeFileSync(join(this.directory, replacement), secret as string, { mode: 0o600, flag: 'wx' });
    }
    try {
      this.store.db.prepare('INSERT INTO provider_profiles (id,name,kind,base_url,model,secret_ref) VALUES (?,?,?,?,?,?) ' +
        'ON CONFLICT(id) DO UPDATE SET name=excluded.name,kind=excluded.kind,base_url=excluded.base_url,model=excluded.model,secret_ref=excluded.secret_ref')
        .run(profileId, name.trim(), kind, url.href.replace(/\/$/, ''), model.trim(), reference);
    } catch (error) { this.removeSecret(replacement); throw error; }
    this.observedSecrets=undefined;
    if (old !== reference) this.removeSecret(old);
    return visible(this.row(profileId));
  }
  remove(id: string) {
    const row = this.row(id);
    this.store.db.prepare('DELETE FROM provider_profiles WHERE id=?').run(id);
    this.observedSecrets=undefined;
    this.removeSecret(row.secret_ref);
  }
}

function requireProviderSecret(kind: ProviderKind, secret: string | undefined) {
  if (kind === 'anthropic' && !secret?.trim()) throw new HttpError(422, 'Anthropic 提供方未设置密钥，请先在设置中填写。');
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

export function providerLaunch(cli: Cli, profile: ProviderConfig | undefined, model?: string, secretPath?: string) {
  const args: string[] = [], env: NodeJS.ProcessEnv = {};
  if (profile && profile.kind !== providerForCli(cli)) throw Error('所选 CLI 不支持此提供方。');
  if (profile?.kind === 'anthropic') {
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
  } else if (profile?.kind === 'openai') {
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
  }
  const selected = model || profile?.model;
  if (selected !== undefined && !validModelId(selected)) throw new HttpError(422,'模型 ID 无效。');
  if (selected) args.push('--model', selected);
  return { args, env };
}
