import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { closeWindowsInspector } from '../src/windows-process-inspector.js';

const state=mkdtempSync(join(tmpdir(),'weave-test-state-'));
const previous=process.env.WEAVE_STATE_DIR;
process.env.WEAVE_STATE_DIR=state;
afterAll(()=>{
  closeWindowsInspector();
  if(previous===undefined)delete process.env.WEAVE_STATE_DIR;
  else process.env.WEAVE_STATE_DIR=previous;
  rmSync(state,{recursive:true,force:true,maxRetries:5,retryDelay:100});
});
