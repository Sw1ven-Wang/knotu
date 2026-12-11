import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { attachWindowsGate, stopWindowsGate, windowsBirth } from './windows-process-inspector.js';

import type { ProcessIdentity } from './execution-runner.js';
export type { ProcessIdentity } from './execution-runner.js';
const linuxBoot = () => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
function proc(pid: number) {
  try {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
    return { state: fields[0], parent: Number(fields[1]), group: Number(fields[2]), session: Number(fields[3]), start: fields[19] };
  } catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT','ESRCH','EACCES','EPERM'].includes(String(error.code))) return;
    throw error;
  }
}
const windowsExe = (relative: string) => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', relative);
const exec=promisify(execFile);
export async function identifyProcess(pid: number, gated=false): Promise<ProcessIdentity> {
  const base = { pid, platform: process.platform, startedAt: new Date().toISOString() };
  if (process.platform === 'linux') {
    const leader = proc(pid);
    if (!leader?.start || leader.group !== pid || leader.session !== pid) throw Error('无法确认 CLI 进程组。');
    return { ...base, pgid: pid, birth: linuxBoot() + ':' + leader.start };
  }
  if (process.platform === 'win32') {
    const birth = gated ? await attachWindowsGate(pid) : await windowsBirth(pid);
    if (!birth) throw Error('无法确认 CLI 进程启动时间。');
    return { ...base, pgid: null, birth:gated?'job:'+birth:birth };
  }
  return { ...base, pgid: pid, birth: '' };
}

function linuxSessionGroups(identity: ProcessIdentity): Set<number> {
  const [boot, start] = identity.birth.split(':'), groups = new Set<number>();
  if (boot !== linuxBoot()) return groups;
  const leader = proc(identity.pid);
  if (leader && leader.start !== start) return groups; // Linux retains the session ID while any member exists.
  for (const name of readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(name)) continue;
    const member = proc(Number(name));
    if (member && member.session === identity.pgid && member.group > 0 && !['Z', 'X'].includes(member.state)) groups.add(member.group);
  }
  return groups;
}

/** Verify identity before signalling, then verify that the process tree has stopped. */
export async function stopRecordedProcess(identity: ProcessIdentity, rootExited = false): Promise<boolean> {
  if (!Number.isSafeInteger(identity.pid) || identity.pid <= 0 || identity.platform !== process.platform) return false;
  try {
    if (process.platform === 'linux' && identity.pgid === identity.pid && identity.birth) {
      for (let attempt = 0; attempt < 20; attempt++) {
        const groups = linuxSessionGroups(identity);
        if (!groups.size) return true;
        for (const group of groups) {
          try { process.kill(-group, 'SIGKILL'); }
          catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) return false; }
        }
        await wait(25);
      }
      return !linuxSessionGroups(identity).size;
    }
    if (process.platform === 'win32') {
      if(/^job:\d+$/.test(identity.birth))return await stopWindowsGate(identity.pid,identity.birth.slice(4));
      const birth = await windowsBirth(identity.pid);
      if (!birth || birth !== identity.birth) return false; // The UI requests operator confirmation when the root cannot be identified.
      await exec(windowsExe('taskkill.exe'), ['/PID', String(identity.pid), '/T', '/F'], { windowsHide: true, timeout: 6000 });
      // taskkill can return before Windows retires the process object.
      for(let attempt=0;attempt<40;attempt++){
        if(await windowsBirth(identity.pid)!==identity.birth)return true;
        await wait(50);
      }
      return false;
    }
    return rootExited;
  } catch { return false; }
}

// A durable Runner handle must still match its recorded native birth if a leader is present.
export async function stopRemoteProcess(identity:ProcessIdentity){
  if(process.platform==='linux'){
    if(!Number.isSafeInteger(identity.pid)||identity.pid<=0||identity.pgid!==identity.pid||
      !/^[0-9a-f-]{36}:[0-9]+$/.test(identity.birth))return false;
    try{
      const [boot,start]=identity.birth.split(':');
      if(boot!==linuxBoot())return false;
      const leader=proc(identity.pid);
      if(leader&&leader.start!==start)return false;
    }catch{return false;}
  }
  return stopRecordedProcess(identity);
}

function belongsToDispatch(pid:number, identity:ProcessIdentity, start:string): string|undefined {
  const target=proc(pid);
  if(!target?.start)return;
  if(target.session===identity.pgid)return target.start;
  let child=target;
  for(let hops=0;hops<128&&child.parent>1;hops++){
    const parent=proc(child.parent);
    if(!parent?.start||BigInt(parent.start)>BigInt(child.start))return;
    if(child.parent===identity.pid)return parent.start===start?target.start:undefined;
    child=parent;
  }
}

function clientInodes(clientPort:number,serverPort:number){
  const port=(value:number)=>value.toString(16).toUpperCase().padStart(4,'0');
  const inodes=new Set<string>();
  // The IPv4 listener also accepts connections from IPv4-mapped client sockets.
  for(const [table,address] of [['tcp','0100007F'],['tcp6','0000000000000000FFFF00000100007F']]){
    const remote=address+':'+port(serverPort);
    let listing:string;
    try{listing=readFileSync('/proc/net/'+table,'utf8');}
    catch(error){if(table==='tcp6'&&(error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}
    for(const line of listing.split('\n').slice(1)){
      const [,source,destination,state, , , , , ,inode]=line.trim().split(/\s+/);
      const [ip,sourcePort]=source?.split(':')??[];
      if(sourcePort===port(clientPort)&&/^(?:[0-9A-F]{6}7F|0000000000000000FFFF0000[0-9A-F]{6}7F)$/.test(ip)&&destination===remote&&state==='01'&&inode!=='0')inodes.add('socket:['+inode+']');
    }
  }
  return inodes;
}

type SocketObservation={at:number;pid?:number;fd?:string;birth?:string};
const socketObservations=new Map<string,SocketObservation>();
const rememberSocket=(key:string,observation:SocketObservation)=>{
  if(socketObservations.size>=1024)socketObservations.delete(socketObservations.keys().next().value!);
  socketObservations.set(key,observation);
};

export function connectionOwner<T>(entries:{identity:ProcessIdentity;owner:T}[],clientPort:number,serverPort:number,requireLeader=false):T|undefined{
  if(process.platform!=='linux'||!entries.length||!clientPort||!serverPort)return;
  try{
    const boot=linuxBoot();
    const candidates=entries.flatMap(entry=>{
      const {identity}=entry;
      const [recordedBoot,start]=identity.birth.split(':');
      const valid=()=>{
        const leader=proc(identity.pid);
        return leader?leader.start===start:!requireLeader;
      };
      return identity.platform==='linux'&&identity.pid===identity.pgid&&recordedBoot===boot&&/^\d+$/.test(start)&&valid()
        ?[{...entry,start,valid}]:[];
    });
    if(!candidates.length)return;
    const inodes=clientInodes(clientPort,serverPort);
    if(!inodes.size)return;
    const key=JSON.stringify([[...inodes].sort(),requireLeader,candidates.map(({identity})=>[identity.pid,identity.birth])]);
    const now=Date.now(), previous=socketObservations.get(key);
    const ownerAt=(pid:number,birth?:string)=>candidates.find(({identity,start,valid})=>{
      const actual=belongsToDispatch(pid,identity,start);
      return actual&&(!birth||birth===actual)&&BigInt(actual)>=BigInt(start)&&valid();
    });
    if(previous&&now-previous.at<250){
      if(previous.pid===undefined)return;
      try{
        if(inodes.has(readlinkSync(previous.fd!))){
          const candidate=ownerAt(previous.pid,previous.birth);
          if(candidate)return candidate.owner;
        }
      }catch{ /* Re-resolve the socket after its observed descriptor changes. */ }
    }
    for(const pid of readdirSync('/proc')){
      if(!/^\d+$/.test(pid))continue;
      const directory='/proc/'+pid+'/fd';
      try{
        for(const fd of readdirSync(directory)){
          try{
            const path=join(directory,fd);
            if(!inodes.has(readlinkSync(path)))continue;
            const holder=Number(pid), candidate=ownerAt(holder);
            if(!candidate)continue;
            const birth=belongsToDispatch(holder,candidate.identity,candidate.start);
            if(!birth||!inodes.has(readlinkSync(path)))continue;
            rememberSocket(key,{at:now,pid:holder,fd:path,birth});
            return candidate.owner;
          }catch{ /* The descriptor can close during inspection. */ }
        }
      }catch{ /* Processes can exit or be inaccessible during inspection. */ }
    }
    rememberSocket(key,{at:now});
  }catch{ /* The kernel did not provide a verified identity. */ }
}

/** A turn capability requires a live, unchanged dispatch root. */
export function ownsTurnConnection(identity:ProcessIdentity|undefined,clientPort:number,serverPort:number):boolean{
  if(process.platform!=='linux')return true;
  return Boolean(identity&&connectionOwner([{identity,owner:true}],clientPort,serverPort,true));
}
