import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, test, vi } from 'vitest';
import { identifyProcess, stopRecordedProcess } from '../src/process-tree.js';
import { WindowsProcessInspector, closeWindowsInspector } from '../src/windows-process-inspector.js';
import { isWindows } from './platform-skips.js';

const mockPipe=(script:string)=>spawn(process.execPath,['-e',script],{stdio:['pipe','pipe','ignore']});
const lines=`const rl=require('node:readline').createInterface({input:process.stdin});`;

test('correlates concurrent Windows process queries and reuses a single pipe',async()=>{
  const start=vi.fn(()=>mockPipe(lines+`
    rl.on('line',line=>{
      const [request,pid]=line.split(' ');
      const value=pid==='10'?'638900100000000001':pid==='20'?'-':'!';
      setTimeout(()=>process.stdout.write(request+' '+value+'\\r\\n'),pid==='10'?30:0);
    });
  `));
  const inspector=new WindowsProcessInspector(start);
  try{
    await expect(Promise.all([inspector.query(10),inspector.query(20)])).resolves.toEqual(['638900100000000001','']);
    await expect(inspector.query(30)).rejects.toThrow('查询失败');
    await expect(inspector.query(10)).resolves.toBe('638900100000000001');
    expect(start).toHaveBeenCalledTimes(1);
  }finally{inspector.close();}
});

test('recreates the Windows inspector after an unexpected exit',async()=>{
  const start=vi.fn(()=>mockPipe(lines+`rl.on('line',line=>console.log(line.split(' ')[0]+' 638900100000000001'));`))
    .mockImplementationOnce(()=>mockPipe('process.stdin.once("data",()=>process.exit(3));'));
  const inspector=new WindowsProcessInspector(start);
  try{
    await expect(inspector.query(30)).rejects.toThrow('管道已退出');
    await expect(inspector.query(30)).resolves.toBe('638900100000000001');
    expect(start).toHaveBeenCalledTimes(2);
  }finally{inspector.close();}
});

test('times out all pending queries for an unresponsive Windows inspector and starts a new one',async()=>{
  const start=vi.fn(()=>mockPipe(lines+`rl.on('line',line=>console.log(line.split(' ')[0]+' -'));`))
    .mockImplementationOnce(()=>mockPipe('process.stdin.resume();'));
  const inspector=new WindowsProcessInspector(start,1500);
  try{
    const results=await Promise.allSettled([inspector.query(10),inspector.query(20)]);
    expect(results).toEqual(Array.from({length:2},()=>({status:'rejected',reason:Error('Windows 进程身份查询超时。')})));
    await expect(inspector.query(30)).resolves.toBe('');
    expect(start).toHaveBeenCalledTimes(2);
  }finally{inspector.close();}
});

test.skipIf(!isWindows)('verifies the Windows root identity and stops its orphaned process tree',async()=>{
  const root=spawn(process.execPath,['-e',`
   const child=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],
      {stdio:'ignore',windowsHide:true});
   console.log(child.pid);setInterval(()=>{},1000);
  `],{detached:true,windowsHide:true,stdio:['ignore','pipe','ignore']});
  const closed=once(root,'close');
  let descendant:number|undefined;
  try{
    const [pid]=await once(root.stdout,'data',{signal:AbortSignal.timeout(8000)});
    descendant=Number(String(pid).trim());
    expect(descendant).toBeGreaterThan(0);
    const identity=await identifyProcess(root.pid!);
    expect(identity.birth).toMatch(/^\d+$/);
    expect(await stopRecordedProcess({...identity,birth:'1'})).toBe(false);
    expect(await identifyProcess(root.pid!)).toMatchObject({birth:identity.birth});
    expect(await stopRecordedProcess(identity)).toBe(true);
    await closed;
    await vi.waitFor(()=>expect(()=>process.kill(descendant!,0)).toThrow(),{timeout:4000});
    descendant=undefined;
  }finally{
    root.kill();
    if(descendant){try{process.kill(descendant);}catch{/* Process tree already exited. */}}
    closeWindowsInspector();
  }
},25000);

test.skipIf(!isWindows)('a registered gate takes its descendants with it when it exits before recovery',async()=>{
  const root=spawn(process.execPath,['-e',`
    process.stdin.once('data',()=>{
      const child=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
      console.log(child.pid);
    });
  `],{windowsHide:true,stdio:['pipe','pipe','ignore']});
  let descendant:number|undefined;
  try{
    const identity=await identifyProcess(root.pid!,true);
    const ready=once(root.stdout,'data',{signal:AbortSignal.timeout(5000)});
    root.stdin.end('start');
    descendant=Number(String((await ready)[0]).trim());
    const exited=once(root,'exit');
    root.kill();
    await exited;
    await vi.waitFor(()=>expect(()=>process.kill(descendant!,0)).toThrow());
    descendant=undefined;
    closeWindowsInspector();
    expect(await stopRecordedProcess(identity)).toBe(true);
    expect(await stopRecordedProcess({...identity,birth:identity.birth.slice(4)})).toBe(false);
  }finally{
    root.kill();
    if(descendant){try{process.kill(descendant);}catch{/* Already exited. */}}
    closeWindowsInspector();
  }
});
