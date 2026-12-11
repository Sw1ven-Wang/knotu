// Always exercise the workflow with the local fake CLI fixture.
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../dist/server.js';
import { git, head } from '../../dist/worktrees.js';

const parent=await mkdtemp(join(tmpdir(),'weave-m6-smoke-'));
const workspace=join(parent,'project');
await mkdir(workspace);
process.env.NODE_ENV='test';
process.env.FAKE_CLI_SESSION_ROOT=parent;
for(const cli of ['CODEX','CLAUDE','ANTIGRAVITY'])process.env['WEAVE_TEST_CLI_'+cli]=fileURLToPath(new URL('fake-cli.mjs',import.meta.url));
await git(workspace,['init','-b','main']);
await writeFile(join(workspace,'base.txt'),'Weave M6 smoke\n');
await writeFile(join(workspace,'common.txt'),'base\n');
await git(workspace,['add','.']);
await git(workspace,['-c','user.name=Weave Test','-c','user.email=smoke@localhost','commit','-m','base']);
const base=await head(workspace);
const app=await startServer({workspace,database:join(parent,'state.sqlite'),port:0,maxCli:2});
const stateRoot=app.engine.worktrees.root;
let turns=0;
const start=app.engine.runner.runTurn.bind(app.engine.runner);
app.engine.runner.runTurn=(cli,options)=>{
    if(turns>=12)throw Error('M6 smoke halted at 12 CLI turns.');
    console.log(JSON.stringify({turn:++turns,cli,cwd:options.cwd,resume:options.sessionId??null}));
    return start(cli,options);
};
const origin=new URL(app.url).origin;
const nonce=new URLSearchParams(new URL(app.bootstrapUrl).hash.slice(1)).get('bootstrap');
const session=await fetch(origin+'/bootstrap',{method:'POST',headers:{Origin:origin,'X-Weave-Request':'1',
  'Content-Type':'application/json'},body:JSON.stringify({nonce})});
if(!session.ok)throw Error('Cannot bootstrap Weave smoke session.');
const cookie=session.headers.get('set-cookie').split(';',1)[0];
const {sessionKey}=await session.json();
async function api(path,method='GET',data){
  const res=await fetch(origin+'/api/'+path,{method,headers:{Origin:origin,Cookie:cookie,'X-Weave-Request':'1','X-Weave-Session':sessionKey,'Content-Type':'application/json'},
    body:data===undefined?undefined:JSON.stringify(data)});
  const result=await res.json();
  if(!res.ok)throw Error(JSON.stringify(result));
  return result;
}
const field=(name,type='artifact')=>({name,type});
const ref=(name,source)=>({...field(name),source,first:true,rework:true});
const agent=(id,cli,prompt,options={})=>({id,name:id,type:'agent',cli,prompt,...options});
const control=(id,type,options={})=>({id,name:id,type,...options});
const edge=(from,to,bindings)=>({id:from+'-'+to,from,to,op:'always',...(bindings?{bindings}:{})});
const judge=agent('judge','claude','[node=judge] [approve-artifact]',
  {permission:'read-only',inputs:[ref('artifact','join.artifact')],fields:[field('approved','boolean')]});
const simple=(conflicting)=>({
  name:conflicting?'Browser conflict':'Browser release',goal:'Produce and review two tiny files',limit:40,dispatch:'pipeline',
  nodes:[control('start','start'),agent('a','codex','[node=a] [write='+ (conflicting?'common':'a')+'.txt:a]',{workspace:'worktree',fields:[field('artifact')]}),
    agent('b','antigravity','[node=b] [write='+ (conflicting?'common':'b')+'.txt:b]',{workspace:'worktree',fields:[field('artifact')]}),
    control('join','join',{mergeArtifacts:true}),judge,control('end','end',{deliver:'join.artifact'})],
  edges:[edge('start','a'),edge('start','b'),edge('a','join'),edge('b','join'),edge('join','judge'),edge('judge','end')],
});
async function run(graph,expected){
  const flow=await api('workflows','POST',{graph});
  const started=await api('workflows/'+flow.id+'/runs','POST');
  for(let i=0;i<1200;i++){
    const snapshot=await api('runs/'+started.id);
    if(snapshot.status!=='running'){
      const dispatches=app.store.dispatches(started.id);
      const errors=dispatches.flatMap(dispatch=>app.engine.sessions.events(dispatch.id,0).filter(item=>['error','stderr'].includes(item.event.kind)));
      const artifacts=app.store.db.prepare('SELECT node,kind,sha,tree,parent FROM artifacts WHERE run_id=?').all(started.id);
      console.log(JSON.stringify({base,flow:flow.id,run:started.id,status:snapshot.status,reason:snapshot.reason,
        release:snapshot.release,conflict:snapshot.conflict,artifacts,errors}));
      if(snapshot.status!==expected)throw Error('Expected '+expected+' but got '+snapshot.status);
      return {flow,snapshot};
    }
    await new Promise(resolve=>setTimeout(resolve,250));
  }
  throw Error('Run did not complete in 5 minutes.');
}
try{
  const {flow,snapshot}=await run(simple(false),'done');
  const result=await api('runs/'+snapshot.id+'/result');
  if((await head(workspace))!==base||result.sha!==snapshot.release.sha)throw Error('Release mutated the project or did not match.');
  const paused=await run(simple(true),'paused');
  const browserFile=process.env.WEAVE_M6_BROWSER_FILE;
  if(browserFile){
    await writeFile(browserFile,JSON.stringify({url:app.issueBootstrapUrl(),workflow:flow.id,conflictWorkflow:paused.flow.id}),{mode:0o600,flag:'wx'});
    console.log(JSON.stringify({url:app.url,workflow:flow.id,conflictWorkflow:paused.flow.id}));
    await new Promise(resolve=>process.once('SIGTERM',resolve));
  }
}finally{
  await app.close();
  await rm(stateRoot,{recursive:true,force:true});
  await rm(parent,{recursive:true,force:true});
}
