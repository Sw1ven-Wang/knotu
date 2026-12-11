import { expect, test, vi } from 'vitest';
import { loadWeb } from './web-harness.js';

test.each([401,403])('shows the recovery overlay for management status %d',async status=>{
  const web=await loadWeb({handle:({path})=>path==='/api/expired'?Response.json({error:'expired'},{status}):undefined});
  await expect(web.evaluate("cliApi('expired')")).rejects.toThrow('expired');
  expect(web.select<HTMLDialogElement>('#managementExpired').open).toBe(true);
  expect(web.select('#managementExpired').textContent).toContain('当前标签页');
  expect(web.evaluate(`(()=>{
    let reloads=0;
    resumeBootstrap('#nothing=example',()=>reloads++);
    resumeBootstrap('#bootstrap=fixture',()=>reloads++);
    return reloads;
  })()`)).toBe(1);
});

test('shows the recovery overlay after WebSocket close 1008',async()=>{
  const web=await loadWeb({stream:true});
  await web.socket.open();
  web.socket.close(1008);
  expect(web.select<HTMLDialogElement>('#managementExpired').open).toBe(true);
});

test('checks the management session after an abnormal socket close',async()=>{
  let restarted=false;
  const web=await loadWeb({stream:true,handle:({path})=>restarted&&path==='/api/status'?
    Response.json({error:'expired'},{status:403}):undefined});
  await web.socket.open();
  restarted=true;
  web.socket.close(1006);
  await vi.waitFor(()=>expect(web.select<HTMLDialogElement>('#managementExpired').open).toBe(true),{timeout:2500});
  expect(web.connections).toHaveLength(1);
});
