export type FailureKind='rate_limit'|'quota_exhausted'|'authentication'|'network'|'timeout'|'other';

const guidance:Record<FailureKind,string>={
  rate_limit:'提供方限流或暂时过载，请稍后继续。',
  quota_exhausted:'提供方额度耗尽，请查看用量或计费，额度恢复后继续。',
  authentication:'CLI 认证失败，请重新登录或检查提供方密钥，然后继续。',
  network:'CLI 无法连接提供方，请检查网络、代理和接口地址，然后继续。',
  timeout:'CLI 回合超时，请检查回合输出，必要时调整超时后继续。',
  other:'',
};

export function classifyFailure(reason:string):FailureKind {
  if(/insufficient[_ -]quota|quota.{0,30}(?:exhausted|exceeded)|(?:monthly|weekly|daily|billing|usage)[_ -]?(?:quota|limit)|credit balance|(?:out of|no remaining) credits|额度.{0,6}(?:不足|用完|耗尽)|欠费/i.test(reason))
    return 'quota_exhausted';
  if(/(?:http(?: status)?[ :]+|status(?: code)?[ :]+)401\b|unauthorized|authentication (?:failed|required)|invalid[_ -]?(?:api key|token)|not logged in|token (?:has )?expired|未登录|认证失败/i.test(reason))
    return 'authentication';
  if(/\b429\b|rate[_ -]?limit|too many requests|overloaded|capacity exhausted|\b(?:502|503|529)\b|限流|过载/i.test(reason))
    return 'rate_limit';
  if(/timed out|timeout|超时|超出等候时间/i.test(reason))return 'timeout';
  if(/ECONN(?:REFUSED|RESET)|ENOTFOUND|EAI_AGAIN|network (?:error|unreachable)|fetch failed|dns lookup|tls handshake|网络错误/i.test(reason))
    return 'network';
  return 'other';
}

export class TurnFailure extends Error {
  constructor(reason:string,readonly kind=classifyFailure(reason)){
    super([guidance[kind],reason].filter(Boolean).join(' '));
  }
}


// Bound the time one dispatch can keep a slot while waiting for a provider.
const retryBudgetMs=30_000;
export function retryDelay(baseMs:number,attempt:number,waitedMs:number):number{
  return Math.max(0,Math.min(baseMs*2**attempt,retryBudgetMs-waitedMs));
}
