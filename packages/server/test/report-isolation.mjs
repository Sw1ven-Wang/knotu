import { probeBwrap } from '../dist/member-isolation.js';
import { adapters } from '../dist/adapters/index.js';

const { outer, nested } = probeBwrap();
const claude = adapters.claude.sandbox();
console.log(JSON.stringify({platform:process.platform,bubblewrap:Boolean(outer),nested,claudeSandbox:claude},null,2));
if(!outer)console.log('Tests requiring a Bubblewrap namespace are explicitly skipped. Vitest reports the skip count.');
if(!claude.available)console.log('Tests requiring the Claude terminal sandbox are explicitly skipped.');
