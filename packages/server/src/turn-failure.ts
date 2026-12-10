export type FailureKind='rate_limit'|'quota_exhausted'|'authentication'|'network'|'timeout'|'other';

const guidance:Record<FailureKind,string>={
  rate_limit:'提供方限流或暂时过载，请稍后继续。',
  quota_exhausted:'提供方额度耗尽，请查看用量或计费，额度恢复后继续。',
  authentication:'CLI 认证失败，请重新登录或检查提供方密钥，然后继续。',
  network:'CLI 无法连接提供方，请检查网络、代理和接口地址，然后继续。',
  timeout:'CLI 回合超时，请检查回合输出，必要时调整超时后继续。',
  other:'',
};

const httpStatus=(reason:string,codes:string)=>new RegExp(
  '(?:(?:HTTP(?:/\\d(?:\\.\\d)?)?(?: status)?|status(?: code)?|error)[ :=]+|^)(?:'+codes+')\\b','i'
).test(reason);

export function classifyFailure(reason:string):FailureKind {
  if(/insufficient[_ -]quota|quota.{0,30}(?:exhausted|exceeded)|(?:monthly|weekly|daily|billing|usage)[_ -]?(?:quota|limit)|credit balance|(?:out of|no remaining) credits|额度.{0,6}(?:不足|用完|耗尽)|欠费/i.test(reason))
    return 'quota_exhausted';
  if(/(?:http(?: status)?[ :]+|status(?: code)?[ :]+)401\b|unauthorized|authentication (?:failed|required)|invalid[_ -]?(?:api key|token)|not logged in|token (?:has )?expired|未登录|认证失败/i.test(reason))
    return 'authentication';
  if(httpStatus(reason,'429|502|503|529')||/rate[_ -]?limit|too many requests|overloaded|capacity exhausted|限流|过载/i.test(reason))
    return 'rate_limit';
  if(httpStatus(reason,'504')||/\bETIMEDOUT\b|timed out|time-?out|超时|超出等候时间/i.test(reason))return 'timeout';
  if(/ECONN(?:REFUSED|RESET|ABORTED)|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|network (?:error|unreachable)|fetch failed|dns lookup|tls handshake|网络错误/i.test(reason))
    return 'network';
  return 'other';
}

export class TurnFailure extends Error {
  afterSideEffects=false;
  readonly resetAt?:number;
  constructor(reason:string,readonly kind=classifyFailure(reason)){
    super([guidance[kind],reason].filter(Boolean).join(' '));
    if(kind==='quota_exhausted')this.resetAt=parseQuotaResetAt(reason);
  }
}


export function parseQuotaResetAt(reason:string, now=Date.now()):number|undefined{
  const retry=reason.match(/retry[-_ ]after["']?\s*[:=]\s*["']?(\d+)(?:\b|["'])/i);
  if(retry&&!/^\d{4}-/.test(reason.slice((retry.index??0)+retry[0].lastIndexOf(retry[1])))){
    const at=now+Number(retry[1])*1000;
    if(Number.isSafeInteger(at)&&at>now&&at<=8.64e15)return at;
  }
  const dated=reason.match(/(?:reset(?:s)?(?:[-_ ]at|[-_ ]time)?|retry[-_ ]after|try again (?:at|on)|重置(?:时间)?)[ "'=:：]+([^\n"]+)/i)?.[1];
  if(!dated)return;
  const iso=dated.match(/^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:\s*(?:Z|[+-]\d\d:?\d\d))?)?/i)?.[0];
  const epoch=dated.match(/^\d{10}(?:\d{3})?\b/)?.[0];
  let at=iso?Date.parse(iso):epoch?Number(epoch)*(epoch.length===10?1000:1):Date.parse(dated.replace(/[.;]$/,''));
  if(!Number.isFinite(at)){
    const clock=dated.match(/^(\d{1,2}):(\d{2})(?:\s*([ap]m))?\b/i);
    if(!clock)return;
    const hour=Number(clock[1]),minutes=Number(clock[2]),meridiem=clock[3]?.toLowerCase();
    if(hour>(meridiem?12:23)||minutes>59||meridiem&&hour===0)return;
    const local=new Date(now);
    local.setHours(meridiem?hour%12+(meridiem==='pm'?12:0):hour,minutes,0,0);
    if(local.getTime()<=now)local.setDate(local.getDate()+1);
    at=local.getTime();
  }
  return at>now&&at<=8.64e15?at:undefined;
}

// Bound the time one dispatch can keep a slot while waiting for a provider.
const retryBudgetMs=30_000;
export function retryDelay(baseMs:number,attempt:number,waitedMs:number):number{
  return Math.max(0,Math.min(baseMs*2**attempt,retryBudgetMs-waitedMs));
}
