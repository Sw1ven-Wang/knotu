import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform === 'win32') {
  const framework = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET');
  const compiler = ['Framework64', 'Framework'].map(dir => join(framework, dir, 'v4.0.30319', 'csc.exe')).find(existsSync);
  if (!compiler) throw Error('Windows 构建需要系统 .NET Framework 4.x C# 编译器。');
  const source = fileURLToPath(new URL('./native/WindowsGateJob.cs', import.meta.url));
  const output = fileURLToPath(new URL('./dist/windows-process-inspector.exe', import.meta.url));
  execFileSync(compiler, ['/nologo', '/optimize+', '/target:exe', '/out:' + output, source], {stdio:'inherit', windowsHide:true});
}
