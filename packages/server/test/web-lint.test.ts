import { ESLint } from 'eslint';
import { fileURLToPath } from 'node:url';
import { expect,test } from 'vitest';

test('web lint rejects unknown globals and unused locals while accepting other scripts and DOM names',async()=>{
  const cwd=fileURLToPath(new URL('../../../',import.meta.url));
  const lint=new ESLint({cwd});
  const [result]=await lint.lintText('function probe(){ const abandoned=5; listenRnus(); listenRuns(); dlg.close(); }',{
    filePath:'apps/web/lint-sample.js',
  });
  expect(result.messages.map(item=>item.ruleId).sort()).toEqual(['no-undef','no-unused-vars']);
});
