import { hasPosixFileModes, hasPosixToolLauncher } from './platform-skips.js';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { AgentTools, submitTool } from '../src/agent-tools.js';

test('turn capabilities are private and cannot outlive the TTL or grant other tools',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'knotu-capability-'));
  const now=vi.spyOn(Date,'now').mockReturnValue(1000);
  try{
    const tools=new AgentTools();
    const capability=tools.open(dir,[submitTool],()=>({message:'ok'}));
    if(hasPosixFileModes)expect(statSync(capability.path).mode&0o777).toBe(0o600);
    const header='Bearer '+capability.token;
    await expect(tools.request(header,async()=>({action:'list'}))).resolves.toEqual({tools:[submitTool]});
    await expect(tools.request(header,async()=>({action:'call',name:'knotu_delegate',arguments:{}})))
      .rejects.toMatchObject({status:403});
    const inFlight=tools.request(header,async()=>{
      now.mockReturnValue(1000+60*60*1000);
      return {action:'call',name:'knotu_submit',arguments:{}};
    });
    await expect(inFlight).rejects.toMatchObject({status:401});
    expect(()=>tools.request(header,async()=>({action:'list'}))).toThrow('回合授权无效');
  }finally{
    now.mockRestore();
    rmSync(dir,{recursive:true,force:true});
  }
});

test.skipIf(!hasPosixToolLauncher)('fallback launcher ignores inherited Node preloads',async()=>{
  const {spawnSync}=await import('node:child_process');
  const {existsSync,writeFileSync}=await import('node:fs');
  const {fallbackCommand}=await import('../src/agent-tools.js');
  const dir=mkdtempSync(join(tmpdir(),'knotu-clean-env-'));
  try{
    const preload=join(dir,'preload.cjs'), marker=join(dir,'marker');
    writeFileSync(preload,"require('node:fs').writeFileSync("+JSON.stringify(marker)+",'loaded')");
    const helper=fallbackCommand(join(dir,'no-credential'),['knotu_submit'])!;
    const child=spawnSync(helper.executable,['knotu_submit','--base64','e30'],{
      env:{...process.env,NODE_OPTIONS:'--require='+preload},encoding:'utf8',
    });
    expect(child.stderr).toContain('no-credential');
    expect(existsSync(marker)).toBe(false);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('summary sharing requires a bounded non-empty Unicode summary',async()=>{
  const {contextIssue}=await import('../src/agent-tools.js');
  const agent={id:'a',name:'a',type:'agent',cli:'codex',prompt:'Task'} as const;
  expect(contextIssue(agent,undefined)).toBe('');
  const sharing={...agent,shareContext:'summary' as const,summaryLimit:2};
  expect(contextIssue(sharing,undefined)).toContain('context_summary');
  expect(contextIssue(sharing,'🙂𠮷')).toBe('');
  expect(contextIssue(sharing,'🙂🙂🙂')).toContain('context_summary');
});
