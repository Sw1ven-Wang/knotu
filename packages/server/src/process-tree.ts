import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

export type ProcessIdentity = { pid: number; pgid: number | null; birth: string; platform: string; startedAt: string };
const linuxBoot = () => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
function proc(pid: number) {
  try {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
    return { state: fields[0], group: Number(fields[2]), session: Number(fields[3]), start: fields[19] };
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
