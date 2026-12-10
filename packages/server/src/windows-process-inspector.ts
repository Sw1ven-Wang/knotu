import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

const queryLoop = String.raw`
$ErrorActionPreference = 'Stop'
while ($null -ne ($line = [Console]::ReadLine())) {
  if ($line -notmatch '^(\d+) (\d+)$') { continue }
  $requestId = $Matches[1]
  $processId = $Matches[2]
  try {
    $process = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $processId)
    $birth = if ($process) { $process.CreationDate.ToUniversalTime().Ticks } else { '-' }
    [Console]::WriteLine("$requestId $birth")
  } catch {
    [Console]::WriteLine("$requestId !")
  }
}
`;
type Pipe = ChildProcessByStdio<Writable,Readable,null>;
type Pending = { resolve: (birth:string)=>void; reject: (error:Error)=>void; timer: NodeJS.Timeout };
const launch = () => spawn(join(process.env.SystemRoot ?? 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),
  ['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(queryLoop,'utf16le').toString('base64')],
  {windowsHide:true,stdio:['pipe','pipe','ignore']});

export class WindowsProcessInspector {
  private pipe?: Pipe;
  private pending=new Map<number,Pending>();
  private sequence=0;

  constructor(private readonly start=launch, private readonly timeoutMs=8000) {}

  query(pid:number):Promise<string> {
    if(!Number.isSafeInteger(pid)||pid<=0)return Promise.reject(Error('无效的进程 ID。'));
    const pipe=this.pipe??this.open();
    const id=++this.sequence;
    this.setPipeReferenced(pipe,true);
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>this.reset(pipe,Error('Windows 进程身份查询超时。')),this.timeoutMs);
      this.pending.set(id,{resolve,reject,timer});
      pipe.stdin.write(id+' '+pid+'\n',error=>{if(error)this.reset(pipe,error);});
    });
  }

  close() {
    if(this.pipe)this.reset(this.pipe,Error('Windows 进程查询管道已关闭。'));
  }

  private open(){
    const pipe=this.start();
    this.pipe=pipe;
    const fail=(error:Error)=>this.reset(pipe,error);
    pipe.on('error',fail);
    pipe.stdin.on('error',fail);
    pipe.stdout.on('error',fail);
    pipe.once('close',()=>fail(Error('Windows 进程查询管道已退出。')));
    createInterface({input:pipe.stdout,crlfDelay:Infinity}).on('line',line=>{
      if(this.pipe!==pipe)return;
      const result=/^(\d+) (\d+|-|!)$/.exec(line);
      const id=Number(result?.[1]), request=this.pending.get(id);
      if(!result||!request)return;
      this.pending.delete(id);
      clearTimeout(request.timer);
      if(result[2]==='!')request.reject(Error('Windows 进程身份查询失败。'));
      else request.resolve(result[2]==='-'?'':result[2]);
      if(!this.pending.size)this.setPipeReferenced(pipe,false);
    });
    return pipe;
  }

  private setPipeReferenced(pipe:Pipe,active:boolean){
    const method=active?'ref':'unref';
    pipe[method]();
    // Node exposes ref/unref on the sockets backing the spawned stdio pipes.
    for(const stream of [pipe.stdin,pipe.stdout])(stream as {ref?:()=>void;unref?:()=>void})[method]?.();
  }

  private reset(pipe:Pipe,error:Error){
    if(this.pipe!==pipe)return;
    this.pipe=undefined;
    for(const request of this.pending.values()){
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    pipe.stdin.destroy();
    pipe.stdout.destroy();
    pipe.kill();
  }
}

const inspector=new WindowsProcessInspector();
export const windowsBirth=(pid:number)=>inspector.query(pid);
export const closeWindowsInspector=()=>inspector.close();
