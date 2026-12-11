import { probeBwrap } from '../dist/member-isolation.js';
import { adapters } from '../dist/adapters/index.js';

const { outer, nested } = probeBwrap();
const claude = adapters.claude.sandbox();
console.log(JSON.stringify({platform:process.platform,bubblewrap:Boolean(outer),nested,claudeSandbox:claude},null,2));
if(process.env.KNOTU_CI_REQUIRE_BWRAP==='1'&&(!outer||!nested||!claude.available)){
  console.error('Linux CI requires outer and nested Bubblewrap namespaces and the Claude shell sandbox.');
  process.exit(1);
}
if(!outer)console.log('Tests requiring a Bubblewrap namespace are explicitly skipped. Vitest reports the skip count.');
if(!claude.available)console.log('Tests requiring the Claude terminal sandbox are explicitly skipped.');
