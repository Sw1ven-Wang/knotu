import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform === 'win32') {
  const framework = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET');
  const compiler = ['Framework64', 'Framework'].map(dir => join(framework, dir, 'v4.0.30319', 'csc.exe')).find(existsSync);
  if (!compiler) throw Error('Windows 构建需要系统 .NET Framework 4.x C# 编译器。');
  const source = fileURLToPath(new URL('./native/WindowsGateJob.cs', import.meta.url));
  const digest = createHash('sha256').update(readFileSync(source)).digest('hex');
  const dist = fileURLToPath(new URL('./dist/', import.meta.url));
  const output = join(dist, 'windows-inspector-' + digest + '.exe');
  const manifest = join(dist, 'windows-inspector.sha256');
  const temporary = join(dist, 'windows-inspector-' + process.pid + '.tmp');
  // Windows locks a running executable. Publish a new name before switching readers.
  try {
    if (!existsSync(output)) {
      execFileSync(compiler, ['/nologo', '/optimize+', '/target:exe', '/out:' + temporary, source], {stdio:'inherit', windowsHide:true});
      try { renameSync(temporary, output); }
      catch (error) { if (!existsSync(output)) throw error; }
    }
    if (!existsSync(manifest) || readFileSync(manifest, 'utf8') !== digest) {
      writeFileSync(temporary, digest);
      renameSync(temporary, manifest);
    }
  } finally {
    rmSync(temporary, {force:true});
  }
}
