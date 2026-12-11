import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync, lstatSync, realpathSync, constants, openSync, fstatSync, fchmodSync, closeSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, rm, chmod, link, realpath } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { cliEnvironment, localDependencies } from './cli-environment.js';
import { adapters } from './adapters/index.js';
import type { Cli } from '@knotu/core';
import { HttpError } from './store.js';

const execute=promisify(execFile);
type RunCommand=(file:string,args:string[],options:{cwd:string;env:NodeJS.ProcessEnv;shell:false;
  timeout:number;maxBuffer:number;killSignal:'SIGKILL';windowsHide?:boolean})=>Promise<unknown>;
export type CliInstallVersion='latest'|'verified';
export const cliInstallPackage=(cli:Cli,version:CliInstallVersion)=>adapters[cli].npm!.name+'@'+
  (version==='verified'?adapters[cli].verifiedVersion:'latest');

export function distribution(){
  if(process.platform!=='linux')return undefined;
  try{
    const values=readFileSync('/etc/os-release','utf8').split('\n').filter(line=>/^ID(?:_LIKE)?=/.test(line))
      .flatMap(line=>line.split('=')[1].replace(/["']/g,'').split(/\s+/));
    if(values.some(id=>['debian','ubuntu'].includes(id)))return 'apt';
    if(values.some(id=>['fedora','rhel','centos'].includes(id)))return 'dnf';
    if(values.includes('arch'))return 'pacman';
  }catch{ /* Unknown Linux distribution. */ }
}

export function dependencyCommand(missing:string[],manager=distribution()){
  if(!missing.length||!manager)return undefined;
  const names=missing.map(name=>name==='bwrap'?'bubblewrap':name).join(' ');
  return 'sudo '+{apt:'apt install',dnf:'dnf install',pacman:'pacman -S'}[manager]+' '+names;
}

export async function npmCommand(){
  const pn=dirname(process.execPath);
  const options=[join(pn,'node_modules','npm','bin','npm-cli.js'),join(pn,'..','lib','node_modules','npm','bin','npm-cli.js')];
  if(process.platform!=='win32')options.push(join(pn,'npm'));
  for(const path of options)if(existsSync(path))return await realpath(path);
}

export async function installCli(cli:Cli,version:CliInstallVersion='latest',run:RunCommand=execute,npmPath=npmCommand()){
  if(process.env.NODE_ENV==='test'&&run===execute)throw Error('测试中必须使用 CLI 安装替身。');
  const npm=await npmPath;
  if(!npm)throw new HttpError(422,'当前 Node.js 没有可用的 npm。请在终端按 CLI 安装说明操作。');
  await run(process.execPath,[npm,'install','--global','--prefix',join(homedir(),'.local'),cliInstallPackage(cli,version)],{
    cwd:homedir(),env:cliEnvironment(process.env),shell:false,windowsHide:true,timeout:120000,maxBuffer:128*1024,killSignal:'SIGKILL',
  });
}

async function privateDir(path:string){
  if(!existsSync(path)){
    await privateDir(dirname(path));
    try{await mkdir(path,{mode:0o700});}
    catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
  }
  if(!(await lstat(path)).isDirectory()||await realpath(path)!==path)throw new HttpError(409,'用户安装目录已重定向。');
}

export function canInstallSocat(){
  return distribution()==='apt'&&existsSync('/usr/bin/apt-get')&&existsSync('/usr/bin/dpkg-deb');
}

export class MissingSocatLibrary extends HttpError {
  readonly command:string;
  constructor(library:string){
    const packageName=library==='libwrap.so.0'?'libwrap0':undefined;
    super(422,'socat 缺少系统共享库 '+library+(packageName?'（软件包 '+packageName+'）':'')+'，请先在系统中安装依赖。');
    this.command='sudo apt install '+(packageName??'socat');
  }
}

export async function installSocat(run:RunCommand=execute, destination=localDependencies()){
  const env=cliEnvironment(process.env);
  const temp=await realpath(await mkdtemp(join(tmpdir(),'knotu-deps-')));
  try{
    const options={cwd:temp,env,shell:false as const,timeout:45000,maxBuffer:128*1024,killSignal:'SIGKILL' as const};
    await run('/usr/bin/apt-get',['download','socat'],options);
    const files=(await readdir(temp)).filter(file=>/^socat_[\w.+%~-]+\.deb$/.test(file));
    if(files.length!==1)throw new HttpError(422,'没有找到唯一的 socat 软件包。');
    await run('/usr/bin/dpkg-deb',['--extract',join(temp,files[0]),join(temp,'extracted')],options);
    const binary=join(temp,'extracted','usr','bin','socat');
    if(!(await lstat(binary)).isFile()||await realpath(binary)!==binary)throw new HttpError(422,'软件包不含可用的 socat 文件。');
    try{await run(binary,['-V'],options);}
    catch(error){
      const stderr=(error as {stderr?:string}|null)?.stderr??'';
      const library=stderr.match(/(?:error while loading shared libraries:|Error loading shared library)\s+([A-Za-z0-9_.+-]+):/i)?.[1];
      if(library)throw new MissingSocatLibrary(library);
      throw error;
    }
    await privateDir(destination);
    const stage=await mkdtemp(join(destination,'.install-'));
    try{
      const staged=join(stage,'socat');
      await copyFile(binary,staged,constants.COPYFILE_EXCL);
      await chmod(staged,0o700);
      await link(staged,join(destination,'socat'));
    }finally{await rm(stage,{recursive:true,force:true});}
  }finally{await rm(temp,{recursive:true,force:true});}
}

export type ModeItem={path:string;mode:number;directory?:boolean};
export function modeMismatch(item:ModeItem){
  if(process.platform==='win32'||!isAbsolute(item.path))return false;
  try{
    const stat=lstatSync(item.path);
    return (item.directory?stat.isDirectory():stat.isFile())&&stat.uid===process.getuid?.()&&
      (item.directory||stat.nlink===1)&&(stat.mode&0o7777)!==item.mode;
  }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error;}
}

export function fixMode(item:ModeItem){
  if(!modeMismatch(item)||realpathSync(dirname(item.path))!==dirname(item.path))return false;
  const expected=lstatSync(item.path);
  const fd=openSync(item.path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=fstatSync(fd);
    if(stat.uid!==process.getuid?.()||stat.ino!==expected.ino||stat.dev!==expected.dev||
      !(item.directory?stat.isDirectory():stat.isFile()&&stat.nlink===1))return false;
    fchmodSync(fd,item.mode);
    return true;
  }finally{closeSync(fd);}
}
