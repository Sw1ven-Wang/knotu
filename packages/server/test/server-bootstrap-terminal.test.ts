import { PassThrough } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { watchBootstrapTerminal } from '../src/bootstrap-terminal.js';
import { app, exchangeBootstrap } from './server-fixture.js';

const nonce=(url:string)=>new URLSearchParams(new URL(url).hash.slice(1)).get('bootstrap');

test('Enter in a TTY reissues bootstrap and invalidates the previous link',async()=>{
  const terminal=Object.assign(new PassThrough(),{isTTY:true});
  const lines:string[]=[];
  const reissue=vi.fn(app.issueBootstrapUrl);
  const stop=watchBootstrapTerminal(terminal,line=>lines.push(line),reissue);
  try{
    terminal.write('unrelated input\n');
    expect(reissue).not.toHaveBeenCalled();
    terminal.write('\n');
    expect(reissue).toHaveBeenCalledTimes(1);
    const fresh=lines[1];
    expect(nonce(fresh)).not.toBe(nonce(app.bootstrapUrl));
    expect((await exchangeBootstrap(app)).status).toBe(401);
    expect((await exchangeBootstrap(app,nonce(fresh))).status).toBe(200);
    expect((await exchangeBootstrap(app,nonce(fresh))).status).toBe(401);
  }finally{
    stop();
    terminal.end();
  }
});

test('non-TTY stdin cannot reissue links and prints restart guidance',()=>{
  const input=new PassThrough(), lines:string[]=[];
  const reissue=vi.fn();
  const stop=watchBootstrapTerminal(input,line=>lines.push(line),reissue);
  try{
    input.end('\n');
    expect(reissue).not.toHaveBeenCalled();
    expect(lines.join('')).toContain('重启');
  }finally{stop();}
});
