import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Readable, Writable } from 'node:stream';

const queryLoop = String.raw`
$ErrorActionPreference = 'Stop'
while ($null -ne ($line = [Console]::ReadLine())) {
  if ($line -notmatch '^(\d+) (\d+)(?: (gate|stop:\d+))?$') { continue }
  $requestId = $Matches[1]
  $processId = $Matches[2]
  $operation = $Matches[3]
  try {
    try {
      $process = [Diagnostics.Process]::GetProcessById([int]$processId)
    } catch [ArgumentException] {
      [Console]::WriteLine("$requestId -")
      continue
    }
    try {
      if ($operation) { $null = $process.Handle }
      $ticks = $process.StartTime.ToUniversalTime().Ticks
      # Persist the same microsecond precision as Win32_Process.CreationDate.
      $birth = $ticks - ($ticks % 10)
      if ($operation -eq 'gate') {
        if (-not ('WindowsGateJob' -as [type])) {
          Add-Type -Path '${fileURLToPath(new URL('../native/WindowsGateJob.cs',import.meta.url)).replaceAll("'","''")}'
        }
        [WindowsGateJob]::Attach($process)
      } elseif ($operation -like 'stop:*') {
        if ($operation.Substring(5) -ne [string]$birth) { throw 'Process identity changed' }
        $process.Kill()
        if (-not $process.WaitForExit(6000)) { throw 'Gate did not exit' }
        $birth = '-'
      }
    } finally {
      $process.Dispose()
    }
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

  query(pid:number,operation?:string):Promise<string> {
    if(!Number.isSafeInteger(pid)||pid<=0)return Promise.reject(Error('无效的进程 ID。'));
    if(operation!==undefined&&!/^(?:gate|stop:\d+)$/.test(operation))return Promise.reject(Error('无效的进程查询。'));
    const pipe=this.pipe??this.open();
    const id=++this.sequence;
    this.setPipeReferenced(pipe,true);
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>this.reset(pipe,Error('Windows 进程身份查询超时。')),this.timeoutMs);
      this.pending.set(id,{resolve,reject,timer});
      pipe.stdin.write(id+' '+pid+(operation?' '+operation:'')+'\n',error=>{if(error)this.reset(pipe,error);});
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
export const attachWindowsGate=(pid:number)=>inspector.query(pid,'gate');
export const stopWindowsGate=async(pid:number,birth:string)=>(await inspector.query(pid,'stop:'+birth))==='';
export const closeWindowsInspector=()=>inspector.close();
