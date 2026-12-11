export const manualReplayNotice='本回合已有副作用，请检查现场后手动继续。';
export const manualReplayRequired=(reason:string|null)=>Boolean(reason?.includes(manualReplayNotice));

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
  if(/insufficient[_ -]quota|quota.{0,30}(?:exhausted|exceeded)|(?:monthly|weekly|daily|billing|usage)[_ -]?(?:quota|limit)|credit balance|(?:5|five)[ _-]?hour limit (?:reached|hit)|(?:you['’]ve|you have) hit your (?:ChatGPT )?(?:usage )?limit|quota[_ -]?(?:exhausted|limit reached)|resource[_ -]exhausted.{0,90}(?:quota|daily)|(?:out of|no remaining) credits|额度.{0,6}(?:不足|用完|耗尽)|欠费/i.test(reason))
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
  constructor(reason:string,readonly kind=classifyFailure(reason),resetAt?:number){
    super([guidance[kind],reason].filter(Boolean).join(' '));
    if(kind==='quota_exhausted')this.resetAt=resetAt??parseQuotaResetAt(reason);
  }
}


export function parseQuotaResetAt(reason:string, now=Date.now()):number|undefined{
  const retry=reason.match(/retry[-_ ]after["']?\s*[:=]\s*["']?(\d+)(?:\b|["'])/i);
  if(retry&&!/^\d{4}-/.test(reason.slice((retry.index??0)+retry[0].lastIndexOf(retry[1])))){
    const at=now+Number(retry[1])*1000;
    if(Number.isSafeInteger(at)&&at>now&&at<=8.64e15)return at;
  }
  const relative=reason.match(/(?:resets?|try again) in\s+([\dhms .a-z]+)(?=[^\w\s]|$)/i)?.[1];
  if(relative){
    const units={h:3600,m:60,s:1};
    const seconds=[...relative.matchAll(/(\d+)\s*(h(?:ours?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)\b/gi)]
      .reduce((sum,part)=>sum+Number(part[1])*units[part[2][0].toLowerCase() as keyof typeof units],0);
    const at=now+seconds*1000;
    if(seconds>0&&Number.isSafeInteger(at)&&at<=8.64e15)return at;
  }
  const pipe=reason.match(/\|\s*(\d{10}|\d{13})\b/);
  if(pipe){
    const at=Number(pipe[1])*(pipe[1].length===10?1000:1);
    if(at>now)return at;
  }
  const dated=reason.match(/(?:reset(?:s)?(?:[-_ ]at|[-_ ]time)?|retry[-_ ]after|try again (?:at|on)|重置(?:时间)?)[ "'=:：]+([^\n"]+)/i)?.[1];
  if(!dated)return;
  const iso=dated.match(/^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:\s*(?:Z|[+-]\d\d:?\d\d))?)?/i)?.[0];
  const epoch=dated.match(/^\d{10}(?:\d{3})?\b/)?.[0];
  let at=iso?Date.parse(iso):epoch?Number(epoch)*(epoch.length===10?1000:1):Date.parse(dated.replace(/[.;]$/,''));
  if(!Number.isFinite(at)){
    const clock=dated.match(/^(\d{1,2})(?::(\d{2}))?(?:\s*([ap]m))?\b/i);
    if(!clock||!clock[2]&&!clock[3])return;
    const hour=Number(clock[1]),minutes=Number(clock[2]??0),meridiem=clock[3]?.toLowerCase();
    if(hour>(meridiem?12:23)||minutes>59||meridiem&&hour===0)return;
    const hours=meridiem?hour%12+(meridiem==='pm'?12:0):hour;
    const timezone=dated.match(/\(([A-Za-z_]+(?:\/[A-Za-z_+-]+)+)\)/)?.[1];
    if(timezone){
      try{
        const formatter=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,hourCycle:'h23',year:'numeric',
          month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'});
        const wall=(time:number)=>{
          const parts=Object.fromEntries(formatter.formatToParts(time).map(part=>[part.type,Number(part.value)]));
          return Date.UTC(parts.year,parts.month-1,parts.day,parts.hour,parts.minute,parts.second);
        };
        const local=new Date(wall(now));
        local.setUTCHours(hours,minutes,0,0);
        const toReal=(target:number)=>{
          const guess=target+Math.floor(now/1000)*1000-wall(now);
          return guess+target-wall(guess);
        };
        at=toReal(local.getTime());
        if(at<=now){local.setUTCDate(local.getUTCDate()+1);at=toReal(local.getTime());}
      }catch{return;}
    }else{
      const local=new Date(now);
      local.setHours(hours,minutes,0,0);
      if(local.getTime()<=now)local.setDate(local.getDate()+1);
      at=local.getTime();
    }
  }
  return at>now&&at<=8.64e15?at:undefined;
}

// Bound the time one dispatch can keep a slot while waiting for a provider.
const retryBudgetMs=30_000;
export function retryDelay(baseMs:number,attempt:number,waitedMs:number):number{
  return Math.max(0,Math.min(baseMs*2**attempt,retryBudgetMs-waitedMs));
}
