import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

export type ProcessIdentity = { pid: number; pgid: number | null; birth: string; platform: string; startedAt: string };
const linuxBoot = () => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
function proc(pid: number) {
  try {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
    return { state: fields[0], parent: Number(fields[1]), group: Number(fields[2]), session: Number(fields[3]), start: fields[19] };
  } catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'ESRCH'].includes(String(error.code))) return;
    throw error;
  }
}
const windowsExe = (relative: string) => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', relative);
function windowsBirth(pid: number): string {
  return execFileSync(windowsExe('WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command',
    '$p=Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '"; if($p){$p.CreationDate.ToUniversalTime().Ticks}'],
  { encoding: 'utf8', windowsHide: true, timeout: 3500 }).trim();
}
export function identifyProcess(pid: number): ProcessIdentity {
  const base = { pid, platform: process.platform, startedAt: new Date().toISOString() };
  if (process.platform === 'linux') {
    const leader = proc(pid);
    if (!leader?.start || leader.group !== pid || leader.session !== pid) throw Error('无法确认 CLI 进程组。');
    return { ...base, pgid: pid, birth: linuxBoot() + ':' + leader.start };
  }
  if (process.platform === 'win32') {
    const birth = windowsBirth(pid);
    if (!birth) throw Error('无法确认 CLI 进程启动时间。');
    return { ...base, pgid: null, birth };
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
      const birth = windowsBirth(identity.pid);
      if (!birth || birth !== identity.birth) return false; // The UI requests operator confirmation when the root cannot be identified.
      execFileSync(windowsExe('taskkill.exe'), ['/PID', String(identity.pid), '/T', '/F'], { windowsHide: true, timeout: 6000 });
      return windowsBirth(identity.pid) !== identity.birth;
    }
    return rootExited;
  } catch { return false; }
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

/** Verify socket ownership by an unchanged process in the dispatch session or descended from its live root. */
export function ownsTurnConnection(identity: ProcessIdentity | undefined, clientPort: number, serverPort: number): boolean {
  if (process.platform !== 'linux') return true;
  if (!identity || identity.platform !== 'linux' || identity.pid !== identity.pgid || !clientPort || !serverPort) return false;
  try {
    const [boot, start] = identity.birth.split(':');
    if (linuxBoot() !== boot || proc(identity.pid)?.start !== start) return false;
    const port = (value: number) => value.toString(16).toUpperCase().padStart(4, '0');
    // The listener binds IPv4. An IPv6 client can reach it with an IPv4-mapped address.
    const inodes = new Set<string>();
    for (const [table, address] of [['tcp','0100007F'],['tcp6','0000000000000000FFFF00000100007F']]) {
      const local = address + ':' + port(clientPort), remote = address + ':' + port(serverPort);
      for (const line of readFileSync('/proc/net/' + table, 'utf8').split('\n').slice(1)) {
        const [, source, destination, state, , , , , , inode] = line.trim().split(/\s+/);
        if (source === local && destination === remote && state === '01' && inode !== '0') inodes.add('socket:[' + inode + ']');
      }
    }
    if (!inodes.size) return false;
    for (const pid of readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      const candidate=Number(pid), birth=belongsToDispatch(candidate,identity,start);
      if(!birth)continue;
      const directory = '/proc/' + pid + '/fd';
      try {
        for (const fd of readdirSync(directory)) {
          try {
            if(inodes.has(readlinkSync(join(directory,fd)))&&proc(identity.pid)?.start===start&&
              belongsToDispatch(candidate,identity,start)===birth)return true;
          } catch { /* File descriptors can close while the peer is being checked. */ }
        }
      } catch { /* Processes can exit while the peer is being checked. */ }
    }
  } catch { /* Deny if the kernel cannot provide a verified identity. */ }
  return false;
}
