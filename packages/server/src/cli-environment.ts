const inherited = /^(?:PATH|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|USER|USERNAME|LOGNAME|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|PROGRAMFILES(?:\(X86\))?|COMMONPROGRAMFILES(?:\(X86\))?|TEMP|TMP|TMPDIR|LANG|LANGUAGE|LC_[A-Z_]+|TERM|COLORTERM|TERM_PROGRAM|NO_COLOR|XDG_(?:CONFIG|DATA|CACHE|STATE|RUNTIME)_?HOME|XDG_RUNTIME_DIR|(?:HTTP|HTTPS|ALL|NO)_PROXY|SSL_CERT_(?:FILE|DIR)|NODE_EXTRA_CA_CERTS|REQUESTS_CA_BUNDLE|CODEX_HOME|CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_(?:API_KEY|AUTH_TOKEN|BASE_URL|MODEL|DEFAULT_(?:OPUS|SONNET|HAIKU)_MODEL)|OPENAI_(?:API_KEY|BASE_URL)|GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_APPLICATION_CREDENTIALS)$/i;

export function cliEnvironment(base: NodeJS.ProcessEnv, injected: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const keyName = (key:string) => process.platform==='win32'?key.toUpperCase():key;
  const env = Object.fromEntries(Object.entries(base).filter(([key]) => inherited.test(key)).map(([key,value])=>[keyName(key),value]));
  for (const [key,value] of Object.entries(injected)) {
    if (/^(?:ORCA_|CLAUDECODE$|CODEX_.*(?:SESSION|THREAD)|CLAUDE_CODE_(?!OAUTH_TOKEN$))/i.test(key)) continue;
    env[keyName(key)]=value;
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
