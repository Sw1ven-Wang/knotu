import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { vi } from 'vitest';
import { probeBwrap } from '../src/member-isolation.js';
import { adapters } from '../src/adapters/index.js';

export const isWindows = process.platform==='win32';
export const hasLinuxProcSocket = process.platform==='linux'&&existsSync('/proc/net/tcp')&&existsSync('/proc/self/fd');
export const hasLinuxProbeShim = process.platform==='linux'&&existsSync('/bin/sh');
export const hasBwrapIsolation = Boolean(probeBwrap().outer);
export const hasClaudeSandbox = adapters.claude.sandbox?.().available===true;
export const hasPosixFileModes = !isWindows;
export const hasPosixToolLauncher = !isWindows&&existsSync('/bin/sh')&&existsSync('/usr/bin/env');
export const hasDebianApt = process.platform==='linux'&&existsSync('/usr/bin/apt-get')&&existsSync('/usr/bin/dpkg-deb');

export function isolateCliLookup(directory:string){
  vi.stubEnv('PATH',join(directory,'missing-cli-bin'));
  for(const key of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA'])vi.stubEnv(key,directory);
}

export async function writeFakeCliBinary(directory:string,name:'codex'|'claude',script:string){
  const binary=join(directory,name+(isWindows?'.cmd':''));
  if(isWindows){
    const entry=join(directory,'node_modules',name==='codex'?'@openai/codex/bin/codex.js':'@anthropic-ai/claude-code/cli.js');
    await mkdir(dirname(entry),{recursive:true});
    await writeFile(entry,script);
    await writeFile(binary,'@echo off\r\n');
  }else{
    await mkdir(directory,{recursive:true});
    await writeFile(binary,'#!/usr/bin/env node\n'+script,{mode:0o700});
  }
  return binary;
}
