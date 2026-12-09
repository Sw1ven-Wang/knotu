import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { AgentTools, submitTool } from '../src/agent-tools.js';

test('turn capabilities are private and cannot outlive the TTL or grant other tools',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'weave-capability-'));
  const now=vi.spyOn(Date,'now').mockReturnValue(1000);
  try{
    const tools=new AgentTools();
    const capability=tools.open(dir,[submitTool],()=>({message:'ok'}));
    if(process.platform!=='win32')expect(statSync(capability.path).mode&0o777).toBe(0o600);
    const header='Bearer '+capability.token;
    await expect(tools.request(header,async()=>({action:'list'}))).resolves.toEqual({tools:[submitTool]});
    await expect(tools.request(header,async()=>({action:'call',name:'weave_delegate',arguments:{}})))
      .rejects.toMatchObject({status:403});
    const inFlight=tools.request(header,async()=>{
      now.mockReturnValue(1000+60*60*1000);
      return {action:'call',name:'weave_submit',arguments:{}};
    });
    await expect(inFlight).rejects.toMatchObject({status:401});
    expect(()=>tools.request(header,async()=>({action:'list'}))).toThrow('回合授权无效');
  }finally{
    now.mockRestore();
    rmSync(dir,{recursive:true,force:true});
  }
});
