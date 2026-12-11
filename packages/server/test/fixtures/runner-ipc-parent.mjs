import { startServer } from '../../dist/server.js';

if(process.env.NODE_ENV!=='test'||!process.env.WEAVE_TEST_CLI_CODEX)throw Error('Expected a fenced fake CLI');
const app=await startServer({workspace:process.argv[2],database:process.argv[3],port:0,runnerProcess:true});
console.log(JSON.stringify({url:app.url,bootstrapUrl:app.bootstrapUrl,runnerPid:app.engine.runner.childPid}));
