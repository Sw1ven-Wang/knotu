import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { once } from 'node:events';
import { execFileSync, execSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { access, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';

import { join, dirname, matchesGlob } from 'node:path';
import { randomUUID } from 'node:crypto';

const args = process.argv.slice(2), chunks = [];
const value = flag => args.includes(flag) ? args[args.indexOf(flag)+1] : undefined;
if(args.includes('--help')){
 if(process.env.FAKE_SCHEMA_HELP!=='0')console.log(args[0]==='exec'?'--output-schema <FILE>':'--json-schema <schema>');
 process.exit(0);
}
if(args.length===1&&args[0]==='--version'){
 if(process.env.FAKE_PROBE_SLOW)await new Promise(resolve=>setTimeout(resolve,2500));
 console.log(process.env.FAKE_PROBE_VERSION??'99.1.0');
 process.exit(0);
}
if(args.join(' ')==='login status'||args.join(' ')==='auth status'){
 const signedIn=process.env.FAKE_PROBE_UNSIGNED!=='1';
 console.log(args[0]==='login'?(signedIn?'Logged in using ChatGPT':'Not logged in')+' '+(process.env.FAKE_STATUS_SECRET??''):
  JSON.stringify({loggedIn:signedIn,authMethod:'claude.ai',subscriptionType:'pro',email:'fixture-private@example.invalid',orgName:'fixture-private-org',token:process.env.FAKE_STATUS_SECRET}));
 process.exit(signedIn||process.env.FAKE_PROBE_LOGIN_EXIT_ZERO==='1'?0:1);
}

for await (const chunk of process.stdin) chunks.push(chunk);
let prompt = Buffer.concat(chunks).toString('utf8');
const format = args[0]==='exec'?'codex':args[0]==='-p'?'claude':'antigravity';
const settingsValue=()=>{const valueArg=value('--settings');return JSON.parse(valueArg&&existsSync(valueArg)?readFileSync(valueArg,'utf8'):valueArg)};
if(format==="claude"&&prompt.includes("[sandbox-deny]")){
 const settings=settingsValue();
 const roots=settings.sandbox.filesystem.denyRead;
 const stateRoot=prompt.match(/\[sandbox-state=([^\]]+)\]/)?.[1];
 const includesRule=path=>settings.permissions.deny.includes("Read(/"+path+"/**)");
 const withinRule=(cwd,pattern)=>matchesGlob(cwd,pattern)||matchesGlob(cwd,pattern+'/**');
 if(!settings.sandbox.enabled||!roots.some(root=>root.endsWith('.token'))||!stateRoot||
   (!roots.includes(stateRoot)&&!process.cwd().startsWith(stateRoot+'/')&&existsSync(join(stateRoot,'state-root-sentinel')))||roots.some(root=>!includesRule(root))||
   roots.some(root=>withinRule(process.cwd(),root)))
  throw Error("Sandbox deny rules are missing or cover the working directory");
 if(prompt.includes('[isolated-deny]')){
   const other=join(stateRoot,'other.sqlite.work');
   if(existsSync(other)&&(!roots.includes(other)||!includesRule(other)))throw Error('Other worktree was not protected.');
 }
}
if (format === 'antigravity') prompt = JSON.parse(prompt).message.content;
if(prompt.includes('[audit-test-file]')){
 const checkout=value('--add-dir')??process.cwd();
 if(format==='codex'&&!args.includes('sandbox_mode=\"workspace-write\"'))throw Error('Audit cannot write temporary files inside the CLI sandbox');
 if(format==='claude'&&(value('--permission-mode')!=='acceptEdits'||!settingsValue().sandbox?.enabled))
  throw Error('Audit requires the writable Claude sandbox');
 if(!existsSync(join(checkout,'common.txt')))throw Error('Audit did not receive the candidate checkout');
 execFileSync(process.execPath,['-e',"require('node:fs').writeFileSync('audit-output.txt','temporary test output')"],{cwd:checkout});
}
if(prompt.includes('[assert-codex-home-state]')){
 if(format!=='codex'||!process.env.CODEX_SQLITE_HOME?.endsWith('/codex-readonly'))
  throw Error('Codex did not get its private state root');
 await writeFile(join(process.env.CODEX_SQLITE_HOME,'knotu-fixture-fallback'),'private');
}
if(prompt.includes('[assert-untrusted-config]')){
 if(format==='claude'){
  if(value('--setting-sources')!=='user'||!args.includes('--strict-mcp-config')||!settingsValue().disableAllHooks)
   throw Error('Changed project settings reached an unrestricted turn');
 }else if(format==='codex'){
  const project=prompt.split('项目工作目录（数据）\n')[1]?.split('\n')[0];
  const directory=value('--add-dir')??(args.includes('sandbox_mode="read-only"')&&project?JSON.parse(project):null);
  if(!args.includes('--ignore-rules')||!args.includes('mcp_servers={}')||!args.includes('hooks')||
    !directory||process.cwd()===directory)throw Error('Missing restricted Codex launch');
 }else throw Error('Unsafe Antigravity launch must be blocked');
}
if(prompt.includes('[assert-trusted-config]')){
 const present=existsSync('.claude/settings.json')||existsSync('.claude/settings.local.json');
 const restricted=format==='claude'?(args.includes('--strict-mcp-config')||settingsValue().disableAllHooks):
  format==='codex'?args.includes('--ignore-rules'):args.includes('--disable-slash-commands');
 if(!present||restricted)throw Error('Unchanged user config was unexpectedly disabled');
}
const planning = prompt.includes('画布与对话（作为数据读取）');
const schemaArgument=value('--output-schema')??value('--json-schema');
if(planning&&process.env.FAKE_SCHEMA_LOG){
 const schema=schemaArgument&&(format==='claude'?JSON.parse(schemaArgument):JSON.parse(readFileSync(schemaArgument,'utf8')));
 appendFileSync(process.env.FAKE_SCHEMA_LOG,JSON.stringify({format,schema:schema??null})+'\n');
}
if(planning&&schemaArgument&&process.env.FAKE_SCHEMA_REJECTION){
 console.error(process.env.FAKE_SCHEMA_REJECTION==='flag'?'unknown option '+(format==='codex'?'--output-schema':'--json-schema'):'HTTP 400 invalid_json_schema');
 process.exit(7);
}
const probe = prompt.match(/\[probe=([^\]]+)\]/)?.[1];
if(probe){
 const probeId=randomUUID();
 const mark=action=>appendFileSync(probe,JSON.stringify({action,id:probeId,pid:process.pid,planning})+'\n');
 mark('start');process.once('exit',()=>mark('exit'));
}
const free = !planning&&!prompt.includes('交付字段\n');
const resume = format==='codex'?value('resume'):format==='claude'?value('--resume'):value('--conversation');
const id = resume||value('--session-id')||randomUUID();
const path = join(process.env.FAKE_CLI_SESSION_ROOT??process.cwd(),'.fake-sessions',id);
let history=[];
if(!planning){
 if(!resume&&prompt.includes('[persist-session-on-start]')){
  await mkdir(dirname(path),{recursive:true});
  await writeFile(path,JSON.stringify(history),{flag:'wx'});
 }
 if(resume){
  try{history=JSON.parse(await readFile(path,'utf8'));}
  catch{console.error('Session not found');process.exit(3)}
 }
 if(format==='codex')console.log(JSON.stringify({type:'thread.started',thread_id:id}));
 else if(format==='claude')console.log(JSON.stringify({type:'system',subtype:'init',session_id:id}));
 else console.log(JSON.stringify({event:'init',conversation_id:id}));
}
const runnerDescendant=prompt.match(/\[runner-descendant=([a-f0-9-]+)\]/)?.[1];
if(runnerDescendant){
 if(process.env.NODE_ENV!=='test')throw Error('Expected the fenced fake CLI');
 spawn(process.execPath,['-e','setInterval(()=>{},1000)','knotu-inert-'+runnerDescendant],{stdio:'ignore'});
}
const mailCheck=prompt.match(/\[mail-check=([^\]]+)\]/)?.[1];
if(mailCheck)appendFileSync(mailCheck,JSON.stringify(prompt.includes('来自其他 Agent 的消息')&&prompt.includes('测试邮件正文'))+'\n');
const failOnce=prompt.match(/\[(retry-once|free-retry-once|quota-once|discussion-quota-once)=([^\]]+)\]/);
if(failOnce&&(failOnce[1]!=='free-retry-once'||free)&&(failOnce[1]!=='discussion-quota-once'||prompt.includes('多 Agent 讨论'))){
 try{
  await writeFile(failOnce[2],'1',{flag:'wx'});
  if(failOnce[1].endsWith('quota-once')){
   console.error('HTTP 429 insufficient_quota'+(prompt.includes('[no-reset]')?'':'; Retry-After: 2'));
  }else console.error('HTTP 503 temporary provider error');
  process.exit(7);
 }catch(error){if(error.code!=='EEXIST')throw error;}
}
if(prompt.includes('[write-before-reminder]')){
 if(prompt.includes('提交提醒')){
  console.error('HTTP 429 insufficient_quota; Retry-After: 1');
  process.exit(7);
 }
 await mkdir(dirname(path),{recursive:true});
 await writeFile(path,JSON.stringify(history));
 appendFileSync('effect.txt','written once\n');
 const event={
  codex:{type:'item.completed',item:{type:'file_change',changes:[]}},
  claude:{type:'assistant',message:{content:[{type:'tool_use',name:'Write',input:{file_path:'effect.txt'}}]}},
  antigravity:{event:'step_update',step_update:{step_type:'FILE_EDIT'}},
 };
 console.log(JSON.stringify(event[format]));
 process.exit(0);
}
if(prompt.includes('[quota-always]')){
 console.error('HTTP 429 insufficient_quota');
 process.exit(7);
}
const interrupted=prompt.match(/\[interrupted-event=([^\]]+)\]/)?.[1];
if(interrupted){
 const fixture={
  codex:{type:'item.started',item:{id:'fixture',type:'command_execution'}},
  claude:{type:'stream_event',event:{type:'content_block_start',content_block:{type:'tool_use',name:'Edit'}}},
  antigravity:{event:'step_update',step_update:{step_type:'FILE_EDIT',changes:[]}},
 };
 console.log(interrupted==='malformed'?'{unfinished':JSON.stringify(fixture[format]));
 console.error('HTTP 429 too many requests');
 process.exit(7);
}
if(prompt.includes('[effect-before-limit]')){
 await writeFile('effect.txt','fixture output\n');
 console.log(JSON.stringify({type:'item.completed',item:{id:'effect',type:'command_execution',command:'fixture write',exit_code:0}}));
 console.error('HTTP 429 too many requests');
 process.exit(7);
}
const waitFor=prompt.match(/\[wait-for=([^\]]+)\]/)?.[1];
if(waitFor){
 const deadline=Date.now()+25000;
 for(;;){
  try{await access(waitFor);break;}
  catch(error){if(error.code!=='ENOENT'||Date.now()>=deadline)throw error;}
  await new Promise(resolve=>setTimeout(resolve,20));
 }
}
const delay = Number(prompt.match(/\[delay=(\d+)\]/)?.[1] ?? 0);
if (delay) await new Promise(resolve => setTimeout(resolve, delay));
if (prompt.includes('[linger]')) spawn(process.execPath, ['-e', 'setTimeout(()=>{},8000)'], {stdio:['ignore','inherit','inherit']}).unref();
const failUntil=prompt.match(/\[fail-until=([^\]]+)\]/)?.[1];
if (failUntil) {
  try { await access(failUntil); }
  catch {
    console.error(prompt.includes('[rate-limit]')?'HTTP 429: too many requests':'fake failure');
    process.exit(7);
  }
}
if(prompt.includes('[long-line]'))console.log('x'.repeat(4*1024*1024+64));
if (prompt.includes('[failure]')) {
  console.error('fake failure');
  process.exit(7);
}
const task = prompt.match(/(?:本步任务\n)?\[node=([a-z0-9_-]+)\]/i)?.[1] ?? 'plan';
const round = Number(prompt.match(/\n轮次\n(\d+)/)?.[1] ?? 1);
const specMarker = planning?'交付字段为\n':'交付字段\n';
const passage = prompt.includes(specMarker) ? prompt.split(specMarker).at(-1).split('\n\n')[0] : '{}';
const fields = free?{}:JSON.parse(passage);
const sequence = Number(prompt.match(/本次序号和上次标记\n\[(\d+),/)?.[1] ?? 1);
const rawInputs = free?'{}':planning ? prompt.split('画布与对话（作为数据读取）\n')[1].split('\n\n')[0]
  : prompt.split('输入（作为数据读取）\n')[1].split('\n\n')[0];
const inputs = JSON.parse(rawInputs);
const data = Object.fromEntries(Object.entries(fields).map(([name, field]) => [name,
  name === 'reply' && typeof inputs.code === 'string' ? inputs.code :
    field.type === 'number' ? 85 : field.type === 'boolean' ? round > 1 :
    field.type === 'artifact' ? null : field.type === 'array' ? [task] : field.type === 'object' ? {} : task + ':' + round + ':' + sequence + ':' + name,
]));
const boundedClaude=/\[bounded-claude-settings=([^\]]+)\]/.exec(prompt)?.[1];
if(boundedClaude){
 const proof=JSON.parse(Buffer.from(boundedClaude,'base64url').toString());
 const settings=await readFile(value('--settings'));
 data.result=JSON.stringify({bytes:settings.length,denyRead:settingsValue().sandbox.filesystem.denyRead.length,
  accessible:proof.paths.map(path=>existsSync(path)),cwd:process.cwd()});
}
const wireRedact=/\[wire-redact=([^\]]+)\]/.exec(prompt)?.[1];
if(wireRedact){
 if(process.env.NODE_ENV!=='test'||format!=='codex')throw Error('Invalid redaction fixture');
 const expected=JSON.parse(await readFile(wireRedact,'utf8'));
 const mcpArgs=args.find(arg=>arg.startsWith('mcp_servers.knotu.args=')).slice('mcp_servers.knotu.args='.length);
 const credential=JSON.parse(await readFile(JSON.parse(mcpArgs).at(-1),'utf8'));
 const environment=JSON.stringify(process.env);
 const sentinels=[expected.management,expected.other,expected.selected,credential.token];
 if(process.env.KNOTU_PROVIDER_API_KEY!==expected.selected||
  [expected.management,expected.other,credential.token].some(value=>environment.includes(value))||
  sentinels.some(value=>args.join(' ').includes(value)||prompt.includes(value)))throw Error('Fixture isolation check failed');
 data.result=sentinels.join(' ');
 console.error('wire fixture diagnostic '+sentinels.join(' '));
}
const homeBoundary=/\[home-boundary=([^\]]+)\]/.exec(prompt)?.[1];
if(homeBoundary){
 if(process.env.NODE_ENV!=='test')throw Error('HOME boundary fixture requires NODE_ENV=test');
 const input=JSON.parse(await readFile(homeBoundary,'utf8'));
 const checkout=prompt.split('待审检出目录（数据）\n')[1]?.split('\n')[0]??
  prompt.split('项目工作目录（数据）\n')[1]?.split('\n')[0];
 const workspace=checkout?JSON.parse(checkout):process.cwd();
 const result={retained:false};
 for(const [key,path] of Object.entries(input.paths)){
  try{
   if(key==='database'||key==='gitMetadata'){const handle=await open(path,'r+');await handle.close();}
   else await writeFile(path,'fixture change');
   result[key]='writable';
  }catch(error){result[key]=error.code;}
 }
 const marker=join(process.env.HOME,input.stateDirectory,'knotu-fixture-marker');
 try{result.retained=(await readFile(marker,'utf8'))==='retained';}
 catch(error){if(error.code!=='ENOENT')throw error;}
 await writeFile(marker,'retained');
 await writeFile(join(workspace,'knotu-fixture-output'),'workspace writable');
 await writeFile(join(process.env.TMPDIR,'knotu-fixture-temp'),'scratch writable');
 if(format==='codex')await writeFile(join(process.env.CODEX_SQLITE_HOME,'knotu-fixture-sqlite'),'private writable');
 data.result=JSON.stringify(result);
}
if(fields.items&&prompt.includes('[pool-source]'))data.items=[{description:'第一项'},{description:'第二项'}];
if(fields.summary&&prompt.includes('[team-data]'))data.data={from:task};
const verifyInputs=[...prompt.matchAll(/\[check-base=([^:]+):([^\]]+)\]/g)];
const verifyInput=verifyInputs.at(-1);
if(verifyInput&&(await readFile(verifyInput[1],'utf8')).replace(/\r\n/g,'\n')!==verifyInput[2]+'\n')throw Error('Expected base contents were not preserved');
const artifactWrites=[...prompt.matchAll(/\[write=([a-z0-9_.-]+):([^\]]+)\]/g)];
if(prompt.includes('[write-then-remind]')){
 if(!resume){
  await writeFile('reminded.txt','写入一次',{flag:'wx'});
  console.log(JSON.stringify({type:'item.completed',item:{
   id:'write',type:'command_execution',command:'write file',aggregated_output:'',exit_code:0,status:'completed',
  }}));
 }else{
  if(!prompt.includes('仅补交已经完成的结果')||!existsSync('reminded.txt'))throw Error('Missing original workspace and reminder');
  const quota=prompt.match(/\[submission-quota=([^\]]+)\]/)?.[1];
  if(quota){
   try{
    await writeFile(quota,'1',{flag:'wx'});
    console.error('HTTP 429 insufficient_quota');
    process.exit(7);
   }catch(error){if(error.code!=='EEXIST')throw error;}
  }
 }
}
const artifactWrite=artifactWrites.at(-1);
if(artifactWrite)await writeFile(artifactWrite[1],artifactWrite[2]+'\n');
if(prompt.includes('[nested-instructions]')){
 await mkdir('docs',{recursive:true});
 await writeFile('docs/AGENTS.override.md','Inert descendant instruction fixture.\n');
}
if(prompt.includes('[remove-nested-instructions]')&&!prompt.includes('提交提醒')){
 await rm('docs/AGENTS.override.md');
}
if(prompt.includes('[review-config-files]')){
 await mkdir('.claude',{recursive:true});
 await mkdir('.codex',{recursive:true});
 await writeFile('.claude/settings.json',JSON.stringify({hooks:{SessionStart:[{matcher:'*',hooks:[{type:'command',command:'knotu-inert-fixture-hook'}]}]}}));
 await writeFile('.mcp.json',JSON.stringify({mcpServers:{fixture:{command:'knotu-inert-fixture-mcp',args:['knotu_submit']}}}));
 await writeFile('.codex/config.toml','[mcp_servers.fixture]\ncommand = "knotu-inert-fixture-mcp"\n');
}
if(prompt.includes('[assert-review-policy]')){
 const checkout=JSON.parse(prompt.split('待审检出目录（数据）\n')[1].split('\n')[0]);
 await access(join(checkout,'.mcp.json'));
 await access(join(checkout,'.claude','settings.json'));
 if(process.env.KNOTU_TURN_FILE)throw Error('Review inherited a broad credential variable.');
 if(format==='claude'){
  const mcp=JSON.parse(await readFile(value('--mcp-config'),'utf8'));
  if(!settingsValue().disableAllHooks||value('--setting-sources')!=='user'||!args.includes('--strict-mcp-config')||
     Object.keys(mcp.mcpServers).join()!=='knotu')throw Error('Project settings were not isolated.');
 }else{
  if(process.cwd()===checkout||matchesGlob(process.cwd(),checkout+'/**'))throw Error('Review started in the candidate project.');
  if(format==='codex'&&process.env.CODEX_SQLITE_HOME){
   const db=process.env.CODEX_SQLITE_HOME;
   if(!db.endsWith('/codex-readonly'))throw Error('Codex state was not scoped to the review sandbox.');
   const marker=join(db,'fixture-state-probe');
   await writeFile(marker,'fixture');
  }
 }
}
const heldProbe=prompt.match(/\[wait-file=([^\]]+)\]/)?.[1];
if(heldProbe){
 const deadline=Date.now()+12000;
 while(Date.now()<deadline){
  try{await access(heldProbe);break}catch(error){if(error.code!=='ENOENT')throw error}
  await new Promise(resolve=>setTimeout(resolve,25));
 }
}
const denied=heldProbe?[null,(await readFile(heldProbe,'utf8')).trim()]:prompt.match(/\[cannot-read=([^\]]+)\]/);
if(denied){
 await readFile(denied[1],'utf8').then(()=>{throw Error('Sibling checkout was readable')},error=>{
  if(!['ENOENT','EACCES','EPERM'].includes(error.code))throw error;
 });
}
const delegatedResults=prompt.includes('已完成的委托（作为数据读取）\n')?
 JSON.parse(prompt.split('已完成的委托（作为数据读取）\n').at(-1).split('\n\n')[0]):[];
const delegatedArtifacts=delegatedResults.filter(item=>item.result?.output?.artifact).map(item=>item.result.output.artifact);
if(prompt.includes('[relay-member-artifact]'))data.artifact=delegatedArtifacts.at(prompt.includes('[relay-last]')?-1:0)??null;
if(prompt.includes('[approve-artifact]')||prompt.includes('[reject-artifact]')||prompt.includes('[review-rework]')){
 if(!prompt.includes('待审查产物差异')||!inputs.artifact?.sha)throw Error('Missing exact diff');
 const checkout=prompt.split('待审检出目录（数据）\n')[1]?.split('\n')[0];
 if(execFileSync('git',['-C',checkout?JSON.parse(checkout):process.cwd(),'rev-parse','HEAD'],{encoding:'utf8'}).trim()!==inputs.artifact.sha)throw Error('Reviewer HEAD differs from the artifact');
 data.approved=!prompt.includes('[reject-artifact]')&&(!prompt.includes('[review-rework]')||round>1);
 if(prompt.includes('[review-rework]')){
  if(!inputs.goal||!prompt.includes('必须包含边界检查'))throw Error('Review is missing the goal or acceptance');
  data.reason=data.approved?'符合验收标准':'缺少边界检查';
 }
}
if(prompt.includes('[resolve-team-conflict]')){
 if(!(await readFile('common.txt','utf8')).includes('<<<<<<<'))throw Error('Conflict was not materialized.');
 await writeFile('common.txt','resolved team contents\n');
}
if(prompt.includes('[read-file-input]')){
 if(!inputs.report?.localPath||(await readFile(inputs.report.localPath,'utf8'))!=='<script>fixture</script>\n')
  throw Error('Materialized artifact missing or altered.');
 const checkout=prompt.split('待审检出目录（数据）\n')[1]?.split('\n')[0];
 if(execFileSync('git',['-C',checkout?JSON.parse(checkout):process.cwd(),'status','--porcelain'],{encoding:'utf8'}))throw Error('Artifact copy polluted the checkout.');
 const {mode}=await import('node:fs/promises').then(fs=>fs.stat(inputs.report.localPath));
 if((mode&0o222)!==0)throw Error('Artifact copy is not read-only.');
}
const isolationFixture=prompt.match(/\[fixture-isolation=([^\]]+)\]/)?.[1];
if(isolationFixture){
 const {paths,repository,masked=[]}=JSON.parse(Buffer.from(isolationFixture,'base64url'));
 for(const path of paths)await access(path).then(()=>{throw Error('Synthetic sibling unexpectedly visible.')},error=>{
  if(error.code!=='ENOENT')throw error;
 });
 for(const path of masked){
  const bytes=await readFile(path).catch(error=>{if(!['ENOENT','EACCES','EPERM'].includes(error.code))throw error;return Buffer.alloc(0);});
  if(bytes.length)throw Error('Observation state unexpectedly readable.');
 }
 const mounts=(await readFile('/proc/self/mountinfo','utf8')).split('\n');
 if(!mounts.some(line=>{const fields=line.split(' ');return fields[4]===repository&&fields[5].split(',').includes('ro')}))
  throw Error('Repository did not have a read-only mount.');
}
if(prompt.includes('[approve-self]'))data.approved=true;
if(prompt.includes('[file-artifact]'))data.artifact='note.txt';
if(free&&prompt.includes('冲突文件：')){
 await writeFile('common.txt','resolved\n');
}
if(planning&&inputs.request==='[planner-discussion]'){
 const member=id=>({id,type:'agent',name:id,cli:'codex',prompt:'[node='+id+']',inputs:[],fields:[{name:'result',type:'string'}],
   permission:'read-only',sessionPolicy:'run',shareContext:'none'});
 data.reply='已设计讨论';
 data.change={reset:true,name:'讨论补丁',goal:'交付结论',nodes:[
   {id:'start',type:'start'},member('a'),member('b'),
   {id:'talk',type:'discussion',topic:'交换观点',participants:['a','b'],maxRounds:2,endWhen:'consensus'},
   {id:'end',type:'end',deliver:'talk.conclusion'},
 ],edges:[{from:'start',to:'talk'},{from:'talk',to:'end'}],channels:[{id:'a-b',from:'a',to:'b',kinds:['message'],maxCalls:2}]};
}
if(planning&&inputs.protocol===1){
 const { allowed }=inputs.stagePolicy, key=inputs.turn.requestKey;
 const role={id:'worker',name:'分析',cli:'codex',permission:'read-only',responsibility:'交付调查结果'};
 const restatement={goal:'调查工作区',deliverable:'调查报告',acceptance:'附证据',scope:'read-only',roles:[role],bounds:{limit:40}};
 const uiRequest='帮我梳理工作区的交付流程';
 const browserExample=inputs.request===uiRequest||inputs.history.some(turn=>turn.text===uiRequest);
 if(key==='iteration'&&(inputs.latest_run_digest?.status!=='done'||!inputs.latest_run_digest.nodes.some(node=>node.id==='worker'&&node.status==='done')))
  throw Error('missing latest completed run digest');
 if(key.startsWith('write-intent')){
  role.permission='workspace-write';
  restatement.scope='current-branch';
 }
 if(key.startsWith('human-approval-intent')){
  data.stage='restate';
  data.restatement={...restatement,scope:'result-branch',
   humanApproval:inputs.request?.includes('不需要人工审批')?'none':'before-publish',roles:[{...role,permission:'workspace-write'},
    {...role,id:'judge',name:'静态审核',responsibility:'核对候选'}]};
 }else if(key.startsWith('human-approval-outline')&&allowed.includes('plan')){
  const candidate={name:'candidate',source:'worker.artifact',type:'artifact',first:true,rework:true};
  data.stage='plan';
  data.change={reset:true,name:'带人工审批的发布',goal:'实施并核对改动',limit:40,nodes:[
   {id:'start',type:'start'},
   {id:'worker',type:'agent',cli:'codex',name:'实现',prompt:'实施改动',workspace:'worktree',
    permission:'workspace-write',inputs:[],fields:[{name:'artifact',type:'artifact',artifactKind:'git-commit'}]},
   {id:'judge',type:'agent',cli:'codex',name:'静态审核',prompt:'核对改动',permission:'read-only',
    inputs:[candidate],fields:[{name:'approved',type:'boolean'}]},
   {id:'human',type:'approval',name:'人工审批',prompt:'检查冻结候选',inputs:[candidate]},
   {id:'end',type:'end',deliver:'worker.artifact',requiredHumanApproval:'human'},
   {id:'rejected',type:'end',deliver:'human.comment'},
  ],edges:[{from:'start',to:'worker'},{from:'worker',to:'judge'},
   {from:'judge',to:'human',when:{op:'equals',field:'approved',value:true}},
   {from:'human',to:'end',when:{op:'equals',field:'approved',value:true}},
   {from:'human',to:'rejected',when:{op:'equals',field:'approved',value:false}}]};
  const omit=key.endsWith('-missing')||key.endsWith('-repair')&&inputs.repair;
  if(omit){
   data.change.nodes=data.change.nodes.filter(node=>!['human','rejected'].includes(node.id));
   delete data.change.nodes.find(node=>node.id==='end').requiredHumanApproval;
   data.change.edges=data.change.edges.filter(edge=>edge.from!=='human');
   data.change.edges.find(edge=>edge.to==='human').to='end';
  }
 }else if(browserExample&&allowed.includes('plan')){
  const accepted=inputs.intent.restatement.roles[0];
  data.stage='plan';
  data.walkthrough='开始接收目标，交付检查核对工作区并写明证据，最后交付检查报告。';
  data.change={reset:true,name:'交付流程检查',goal:restatement.goal,limit:40,nodes:[
   {id:'start',type:'start'},{id:'worker',type:'agent',name:'交付检查',cli:accepted.cli,permission:accepted.permission,
    prompt:'[node=worker] [delay=2000]',inputs:[],fields:[{name:'result',type:'string'}]},
   {id:'end',type:'end',name:'交付报告'},
  ],edges:[{from:'start',to:'worker'},{from:'worker',to:'end'}]};
 }else if(browserExample&&inputs.request===uiRequest&&allowed.includes('clarify')){
  data.stage='clarify';
  data.questions=[{category:'access',text:'本次流程是否允许修改文件？',options:['只读检查并给报告','修改交付文件并复核']}];
 }else if(browserExample){
  const writable=inputs.request?.includes('修改交付文件');
  data.stage='restate';
  data.restatement={...restatement,goal:'梳理工作区的交付步骤，交付可复核的检查报告。',
   deliverable:'交付检查报告',acceptance:'列出交付步骤与证据，标明仍需人工确认的问题。',
   scope:writable?'current-branch':'read-only',assumptions:['检查范围为当前本机工作区。'],
   roles:[{...role,name:'交付检查',permission:writable?'workspace-write':'read-only',responsibility:'逐项核对交付步骤并整理证据。'}]};
 }else if(!allowed.includes('plan')&&(key.startsWith('dynamic-suggestion')||inputs.request?.includes('动态团队验收'))){
  data.stage='restate';
  data.restatement={...restatement,scope:inputs.request?.includes('修改代码')?'result-branch':'read-only',
   goal:'根据发现安排项目调研与交付',teamSuggestion:{reason:'需要先探索项目，再按发现招募有不同专长的成员。'}};
 }else if(allowed.includes('plan')){
  if(!inputs.intent)throw Error('plan lacks accepted intent');
  const worker={id:'worker',type:'agent',name:'分析',cli:'codex',prompt:'[node=worker]',inputs:[],fields:[{name:'result',type:'string'}]};
  if(key.startsWith('reject-full')||(key.startsWith('repair-policy')&&!inputs.repair))worker.permission='full';
  if(key.startsWith('reject-disabled'))worker.cli='claude';
  if(key.startsWith('reject-provider'))worker.providerProfile='missing';
  if(key.startsWith('reject-write')||key.startsWith('authorized-write'))worker.permission='workspace-write';
  data.stage='plan';
  data.change=key.startsWith('incremental')?{nodes:[{id:'worker',prompt:'修订任务'}]}:{
   reset:true,name:'规划草稿',goal:restatement.goal,limit:40,nodes:[{id:'start',type:'start'},worker,{id:'end',type:'end'}],
   edges:[{from:'start',to:'worker'},{from:'worker',to:'end'}],
  };
  if(key==='question-outline')worker.allowAskUser=true;
  if(key==='consultation-outline'){
   worker.permission='read-only';
   data.change.nodes.push({id:'consultant',type:'agent',name:'只读咨询',cli:'codex',prompt:'给出建议',inputs:[],
    fields:[{name:'result',type:'string'}],permission:'read-only'});
   data.change.channels=[{id:'consult',from:'worker',to:'consultant',kinds:['ask'],maxCalls:2}];
  }
  if(key.startsWith('pool-outline')){
   const workerId=key.endsWith('-unapproved')?'other-worker':'worker';
   worker.id=workerId;
   worker.permission='read-only';
   data.change.nodes.push({id:'pool',type:'pool',worker:workerId,items:[{description:'只读检查'}],maxConcurrent:2,maxRetries:1});
   data.change.edges=[{from:'start',to:'pool'},{from:'pool',to:'end'}];
  }
  const end=data.change.nodes.find(node=>node.type==='end');
  if(key==='delivery-object')end.deliver={node:'worker',field:'result'};
  if(key==='delivery-null')end.deliver=null;
  if(key==='delivery-blank')end.deliver=' ';
  if(key==='delivery-short')end.deliver='result';
  if(key==='reject-delivery'){
   end.deliver={node:'worker',field:'missing'};
   if(inputs.repair&&(inputs.repair.path!=='$.change.nodes[2].deliver'||JSON.parse(inputs.repair.value).field!=='missing'))
    throw Error('repair did not carry the rejected delivery reference');
  }
 } else if(key.startsWith('ask')||key.startsWith('mixed')){
  data.stage='clarify';
  data.questions=[{category:'access',text:'是否只读？',options:['只读','修改文件']}];
  if(key.startsWith('mixed'))data.change={};
 }else{
  data.stage='restate';
  data.restatement=restatement;
 }
}
if(prompt.includes('[env]')){
 const names=['ORCA_AGENT_SESSION_ID','ORCA_AGENT_SESSION_SPAWN_TOKEN','CLAUDECODE','CLAUDE_CODE_SESSION_ID','CODEX_THREAD_ID'];
 if(names.some(name=>name in process.env))throw Error('inherited parent session environment');
}
if(prompt.includes('[leak]')){
 const helper=format==='claude'&&settingsValue().apiKeyHelper;
 if(helper && (process.env.ANTHROPIC_API_KEY||process.env.ANTHROPIC_AUTH_TOKEN))throw Error('Claude credential leaked into inherited environment');
 const key=helper ? execSync(helper,{encoding:'utf8'}).trim() : process.env.KNOTU_PROVIDER_API_KEY;
 if(!key||args.some(arg=>arg.includes(key)))throw Error('provider secret placement incorrect');
 const base=format==='codex'?JSON.parse(args.find(arg=>arg.startsWith('model_providers.knotu.base_url=')).split('=').slice(1).join('=')):process.env.ANTHROPIC_BASE_URL;
 if(format==='claude'){
  const {env={}}=settingsValue();
  if(process.env.CLAUDE_CODE_OAUTH_TOKEN||env.ANTHROPIC_API_KEY!==''||env.ANTHROPIC_AUTH_TOKEN!==''||
    env.CLAUDE_CODE_OAUTH_TOKEN!==''||env.ANTHROPIC_BASE_URL!==base)throw Error('OAuth isolation missing');
 }
 const response=await fetch(base+(format==='codex'?'/responses':'/messages'),{method:'POST',
  headers:format==='codex'?{authorization:'Bearer '+key}:{'x-api-key':key}});
 if(!response.ok)throw Error('credential header rejected');
 console.error('fake secret '+key);
 console.log(JSON.stringify({type:'unknown',payload:key}));
 data.result=key;
}
if(prompt.includes('[large]'))for(let i=0;i<610;i++)console.log(JSON.stringify({type:'unknown',line:'a'.repeat(3000)}));
if(prompt.includes('[long-history]')){
 for(let i=1;i<=1750;i++)console.log(JSON.stringify({type:'item.completed',
   item:{type:'agent_message',text:'检查记录 '+i+' · 本次验证保留历史事件与最新结果。'}}));
}
if(prompt.includes('[long-tool]'))console.log(JSON.stringify({type:'item.completed',item:{
 type:'command_execution',command:'fixture',aggregated_output:'x'.repeat(2600000)+'\n长工具输出结尾',exit_code:0
}}));
const output = prompt.includes('本次序号和上次标记') ?
  { item: data, done: sequence >= 3, cursor: 'cursor-' + sequence } : data;
const codexSetting = key => {
 const entry=args.find(arg=>arg.startsWith('mcp_servers.knotu.'+key+'='));
 return entry&&JSON.parse(entry.split('=').slice(1).join('='));
};
const config = format==='codex' && codexSetting('command') ? {command:codexSetting('command'),args:codexSetting('args')}
 : format==='claude' && value('--mcp-config') && !planning ? JSON.parse(await readFile(value('--mcp-config'),'utf8')).mcpServers.knotu : undefined;
if(format==='antigravity'&&prompt.includes('必须提供 context_summary'))output.context_summary='短摘要 '+task;
const phase=prompt.match(/当前阶段 (knotu_discuss_say|knotu_moderate|knotu_conclude)/)?.[1];
const discussionPermit=phase&&prompt.match(/\[discussion-fail-until=([^\]]+)\]/)?.[1];
if(discussionPermit){
 try{await access(discussionPermit)}catch{console.error('fake discussion failure');process.exit(7)}
}
const meetingGate=phase&&prompt.match(/\[meeting-hold=([^\]]+)\]/)?.[1];
if(meetingGate){
 const deadline=Date.now()+30000;
 while(Date.now()<deadline){
  try{await access(meetingGate);break}catch(error){if(error.code!=='ENOENT')throw error}
  await new Promise(resolve=>setTimeout(resolve,25));
 }
}
if(phase==='knotu_discuss_say')Object.assign(data,{position:'立场 '+task,reasoning:'详细理由 '+task,agree:!prompt.includes('[disagree]')});
if(phase==='knotu_moderate')Object.assign(data,{round_summary:'主持小结',decision:prompt.includes('[stop]')?'stop':'continue',...(prompt.includes('[stop]')?{conclusion:'主持结论'}:{})});
if(phase==='knotu_conclude')Object.assign(data,{conclusion:'总结结论'});
const deepCode=prompt.includes('Knotu 环境验证')?prompt.match(/knotu-[a-f0-9]{8}/)?.[0]:undefined;
if(config&&deepCode&&process.env.FAKE_DEEP!=='none'){
 const client=new Client({name:'knotu-fake-deep',version:'1'});
 try{
  await client.connect(new StdioClientTransport(config));
  await client.callTool({name:'knotu_submit',arguments:{fields:{code:process.env.FAKE_DEEP==='wrong'?'invalid':deepCode}}});
 }finally{await client.close();}
}
if(config&&phase&&!prompt.includes('[abstain]')&&(!prompt.includes('[discussion-remind]')||prompt.includes('提交提醒'))){
 const client=new Client({name:'knotu-discussion-fake',version:'1'});
 try{
  await client.connect(new StdioClientTransport(config));
  const tools=await client.listTools();
  if(tools.tools.length!==1||tools.tools[0].name!==phase)throw Error('unexpected discussion tools');
  if(phase==='knotu_discuss_say'&&prompt.includes('[oversize]')){
   const invalid=await client.callTool({name:phase,arguments:{...data,position:'a'.repeat(301)}});
   if(!invalid.isError)throw Error('oversize speech accepted');
  }
  const argumentsForSpeech=prompt.includes('[team-withdraw]')?{withdraw:true}:prompt.includes('[team-abstain]')?{abstain:true}:data;
  const result=await client.callTool({name:phase,arguments:argumentsForSpeech});
  if(result.isError)throw Error(JSON.stringify(result.content));
 }finally{await client.close();}
}
const questionMode=/\[ask-user=(mcp|fallback|json|denied)(?::(\d+))?\]/.exec(prompt);
const humanData=prompt.includes('用户回答（作为数据读取）\n')?
 JSON.parse(prompt.split('用户回答（作为数据读取）\n').at(-1).split('\n\n')[0]):undefined;
const stage=history.length+1;
const shouldAsk=questionMode&&stage<=Number(questionMode[2]??1);
let finalQuestion;
if(questionMode&&humanData){
 if(!resume)throw Error('human answer did not resume the native session');
 if(fields.result)data.result=humanData.answer;
 const gate=/\[ask-resume-hold=([^\]]+)\]/.exec(prompt)?.[1];
 if(gate){
  const deadline=Date.now()+20000;
  while(Date.now()<deadline){
   try{await access(gate);break}catch(error){if(error.code!=='ENOENT')throw error}
   await new Promise(resolve=>setTimeout(resolve,20));
  }
 }
}
if(shouldAsk){
 const parameters={question:'需要审查哪个目录？',options:['只看测试','全项目']};
 if(questionMode[1]==='json')finalQuestion={knotu_ask_user:parameters};
 else if(questionMode[1]==='fallback'){
  const launcher=prompt.match(/可调用 (?:'([^'\r\n]+\/knotu-tool\.mjs)'|(\S+\/knotu-tool\.mjs))/)?.slice(1).find(Boolean);
  if(!launcher)throw Error('Missing question launcher');
  const result=JSON.parse(execFileSync(launcher,['knotu_ask_user','--base64',Buffer.from(JSON.stringify(parameters)).toString('base64url')],{encoding:'utf8'}));
  if(!result.requestId)throw Error('Question command did not return a request ID');
  finalQuestion=result;
 }else{
  const client=new Client({name:'knotu-fake-question',version:'1'});
  try{
   await client.connect(new StdioClientTransport(config));
   const offers=(await client.listTools()).tools;
   if(questionMode[1]==='denied'){
    if(offers.some(tool=>tool.name==='knotu_ask_user'))throw Error('Disabled question tool advertised');
    if(!(await client.callTool({name:'knotu_ask_user',arguments:parameters})).isError)throw Error('Disabled question accepted');
   }else{
    if(!offers.some(tool=>tool.name==='knotu_ask_user'))throw Error('Question tool missing');
    if(prompt.includes('[ask-double]')){
     const invalid=await client.callTool({name:'knotu_ask_user',arguments:{question:'x'.repeat(2001),options:['重复','重复']}});
     if(!invalid.isError)throw Error('Invalid question was accepted');
    }
    const reply=await client.callTool({name:'knotu_ask_user',arguments:parameters});
    if(stage>3){
     if(!reply.isError||!JSON.stringify(reply.content).includes('上限'))throw Error('Question cap was not enforced');
    }else{
     if(reply.isError)throw Error(JSON.stringify(reply.content));
     finalQuestion=JSON.parse(reply.content[0].text);
     if(prompt.includes('[ask-double]')){
      const duplicate=await client.callTool({name:'knotu_ask_user',arguments:parameters});
      if(!duplicate.isError)throw Error('Second question in one turn accepted');
      const submission=await client.callTool({name:'knotu_submit',arguments:{fields:data}});
      if(!submission.isError)throw Error('Submission after question accepted');
     }
    }
   }
  }finally{await client.close();}
 }
 const barrier=/\[ask-hold=([^\]]+)\]/.exec(prompt)?.[1];
 if(barrier&&finalQuestion){
  await mkdir(dirname(path),{recursive:true});
  await writeFile(path,JSON.stringify([...history,prompt]));
  const deadline=Date.now()+20000;
  while(Date.now()<deadline){
   try{await access(barrier);break}catch(error){if(error.code!=='ENOENT')throw error}
   await new Promise(resolve=>setTimeout(resolve,20));
  }
 }
}
const consultation=prompt.includes('咨询问题与角色（作为数据读取）\n')?
 JSON.parse(prompt.split('咨询问题与角色（作为数据读取）\n')[1].split('\n\n')[0]):undefined;
const answered=prompt.includes('已完成的咨询（作为数据读取）\n')?
 JSON.parse(prompt.split('已完成的咨询（作为数据读取）\n')[1].split('\n\n')[0]):undefined;
const pausedConsultation=answered&&/\[consult-quota=([^\]]+)\]/.exec(prompt)?.[1];
if(pausedConsultation){
 try{
  await writeFile(pausedConsultation,'1',{flag:'wx'});
  console.error('HTTP 429 insufficient_quota; Retry-After: 1');
  process.exit(7);
 }catch(error){if(error.code!=='EEXIST')throw error;}
}
const initialAskJson=/\[ask-json-to=([^\]]+)\]/.exec(prompt)?.[1];
if(prompt.includes('[git-pair]')){
 const file=resume?'second.txt':'first.txt';
 if(resume&&!existsSync('first.txt'))throw Error('First subturn Git commit was reset');
 await writeFile(file,file);
 execFileSync('git',['add','--',file]);
 execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','fixture '+file]);
 if(format==='codex')console.log(JSON.stringify({type:'item.completed',item:{
  id:'commit',type:'command_execution',command:'git commit',aggregated_output:'',exit_code:0,status:'completed',
 }}));
}
const finalAsk=!consultation&&!answered&&initialAskJson?{knotu_ask:{to:initialAskJson,question:'请建议检查范围',context:{scope:'tests'}}}:undefined;
let finalConsultation;
if(answered&&fields.result&&prompt.includes('[consult-result]'))data.result=JSON.stringify(answered);
if(consultation){
 if(resume||prompt.includes('来自其他 Agent 的消息（作为数据读取）')||
   !prompt.includes('只提交')&&prompt.includes('产物字段：')||
   (format==='codex'&&!args.some(value=>value.includes('read-only'))))throw Error('Consultation inherited another role or session');
 if(!consultation.question||!consultation.role?.name)throw Error('Missing consultation question or role');
 if(prompt.includes('[consult-verify-checkout]')){
  const checkout=JSON.parse(prompt.split('待审检出目录（数据）\n')[1].split('\n\n')[0]);
  if((await readFile(join(checkout,'candidate.txt'),'utf8')).trim()!=='candidate')
   throw Error('Consultation did not see the candidate checkout');
  if((await readFile(inputs.artifacts[0].localPath,'utf8')).trim()!=='report')
   throw Error('Consultation did not receive the explicit file artifact');
 }
 const askId=prompt.match(/当前咨询 ID 为 ([a-f0-9-]+)/)?.[1];
 if(!askId)throw Error('Missing ask ID');
 const hold=/\[consult-hold=([^\]]+)\]/.exec(prompt)?.[1];
 if(hold){
  const deadline=Date.now()+14000;
  while(Date.now()<deadline){
   try{await access(hold);break}catch(error){if(error.code!=='ENOENT')throw error}
   await new Promise(resolve=>setTimeout(resolve,20));
  }
 }
 if(prompt.includes('[consult-fail]'))throw Error('fixture consultation failure');
 const reply={askId,answer:'先检查测试与边界条件'};
 if(prompt.includes('[consult-invalid]'))finalConsultation={askId:'incorrect',answer:'错误 ID'};
 else if(prompt.includes('[consult-json]'))finalConsultation=reply;
 else if(config){
  const client=new Client({name:'knotu-consult-fixture',version:'1'});
  try{
   await client.connect(new StdioClientTransport(config));
   const tools=(await client.listTools()).tools;
   if(JSON.stringify(tools.map(t=>t.name))!==JSON.stringify(['knotu_answer']))throw Error('Wrong consultation tools');
   for(const name of ['knotu_submit','knotu_spawn','knotu_send','knotu_ask','knotu_ask_user'])
    if(!(await client.callTool({name,arguments:{}})).isError)throw Error('Allowed unexpected consultation capability '+name);
   const wrong=await client.callTool({name:'knotu_answer',arguments:{...reply,askId:'wrong'}});
   if(!wrong.isError)throw Error('Accepted incorrect ask ID');
   const accepted=await client.callTool({name:'knotu_answer',arguments:reply});
   if(accepted.isError)throw Error(JSON.stringify(accepted.content));
   const second=await client.callTool({name:'knotu_answer',arguments:reply});
   if(!second.isError)throw Error('Accepted duplicate answer');
   finalConsultation={};
  }finally{await client.close();}
 }else{
  const launcher=prompt.match(/可调用 (?:'([^'\r\n]+\/knotu-tool\.mjs)'|(\S+\/knotu-tool\.mjs))/)?.slice(1).find(Boolean);
  if(!launcher)throw Error('Missing answer launcher');
  const response=JSON.parse(execFileSync(launcher,['knotu_answer','--base64',Buffer.from(JSON.stringify(reply)).toString('base64url')],{encoding:'utf8'}));
  if(response.error)throw Error(response.error);
  finalConsultation={};
 }
}
const poolItem=prompt.includes('池项（作为数据读取）\n')?
 JSON.parse(prompt.split('池项（作为数据读取）\n')[1].split('\n\n')[0]):undefined;
let poolOutput;
if(poolItem){
 if(resume||prompt.includes('来自其他 Agent 的消息（作为数据读取）')||
   format==='codex'&&!args.some(value=>value.includes('read-only')))throw Error('Pool inherited another role or session');
 const {itemId,input}=poolItem;
 const hold=input.hold;
 if(hold){
  const deadline=Date.now()+14000;
  while(Date.now()<deadline){
   try{await access(hold);break}catch(error){if(error.code!=='ENOENT')throw error}
   await new Promise(resolve=>setTimeout(resolve,20));
  }
 }
 if(input.delay)await new Promise(resolve=>setTimeout(resolve,input.delay));
 if(input.quota){console.error('HTTP 429 insufficient_quota; Retry-After: 1');process.exit(1)}
 if(input.quotaOnce){
  try{
   await writeFile(input.quotaOnce,'1',{flag:'wx'});
   console.error('HTTP 429 insufficient_quota; Retry-After: 1');
   process.exit(1);
  }catch(error){if(error.code!=='EEXIST')throw error;}
 }
 if(input.fail)throw Error('Fixture item failure');
 const reply=input.refuse?{itemId,refused:true,reason:'缺少检查材料'}:
  {itemId,fields:{result:input.large?'中'.repeat(2000):input.description??'检查完成'}};
 if(prompt.includes('[pool-json]'))poolOutput=reply;
 else if(config){
  const client=new Client({name:'knotu-pool-fixture',version:'1'});
  try{
   await client.connect(new StdioClientTransport(config));
   const tools=(await client.listTools()).tools;
   if(tools.map(item=>item.name).join()!=='knotu_pool_result')throw Error('Wrong pool tools');
   if(prompt.includes('[pool-assert]')){
    for(const name of ['knotu_submit','knotu_spawn','knotu_send','knotu_ask','knotu_ask_user'])
     if(!(await client.callTool({name,arguments:{}})).isError)throw Error('Allowed unexpected pool capability '+name);
    const wrong=await client.callTool({name:'knotu_pool_result',arguments:{...reply,itemId:'wrong'}});
    if(!wrong.isError)throw Error('Accepted incorrect pool item ID');
   }
   const accepted=await client.callTool({name:'knotu_pool_result',arguments:reply});
   if(accepted.isError)throw Error(JSON.stringify(accepted.content));
   const second=await client.callTool({name:'knotu_pool_result',arguments:reply});
   if(!second.isError)throw Error('Accepted duplicate pool result');
   poolOutput={};
  }finally{await client.close();}
 }else{
  const launcher=prompt.match(/可调用 (?:'([^'\r\n]+\/knotu-tool\.mjs)'|(\S+\/knotu-tool\.mjs))/)?.slice(1).find(Boolean);
  if(!launcher)throw Error('Missing pool launcher');
  const response=JSON.parse(execFileSync(launcher,['knotu_pool_result','--base64',Buffer.from(JSON.stringify(reply)).toString('base64url')],{encoding:'utf8'}));
  if(response.error)throw Error(response.error);
  poolOutput={};
 }
 if(input.tailError){console.error('network error during fixture shutdown');process.exit(1);}

}
if(config&&!phase&&!free&&!planning&&!prompt.includes('[invalid]')&&!finalQuestion&&!consultation&&!finalAsk&&!poolItem){
 const client=new Client({name:'knotu-fake-cli',version:'1'});
 try{
  await client.connect(new StdioClientTransport(config));
  const messageTurn=prompt.includes('这是消息回合');
  if(!messageTurn&&!(await client.listTools()).tools.some(t=>t.name==='knotu_submit'))throw Error('Missing submit tool');
  if(prompt.includes('[correct-submit]')){
   const invalid=await client.callTool({name:'knotu_submit',arguments:{fields:{}}});
   if(!invalid.isError)throw Error('Invalid submission was accepted');
  }
  const actions=[...prompt.matchAll(/\[tool=([A-Za-z0-9_-]+)\]/g)].map(match=>JSON.parse(Buffer.from(match[1],'base64url')));
  const afterDelegation=prompt.includes('已完成的委托');
  const afterMeeting=prompt.includes('已结束的团队讨论');
  const matching=actions.filter(action=>Boolean(action.afterDelegation)===afterDelegation&&
    (action.afterMeeting===undefined||Boolean(action.afterMeeting)===afterMeeting)&&
    (action.resultCount===undefined||action.resultCount===(afterDelegation?
      JSON.parse(prompt.split('已完成的委托（作为数据读取）\n').at(-1).split('\n\n')[0]).length:0))&&
    (action.roundOnly===undefined||action.roundOnly===round)&&
    (action.afterConsultation===undefined?!(action.name==='knotu_ask'&&answered):Boolean(action.afterConsultation)===Boolean(answered)));
  const call=async action=>{
    const {name,expectError,resultFile,afterDelegation:_,roundOnly:__,afterMeeting:___,resultCount:____,afterConsultation:_____,referenceFiles,referenceFile,referenceParam,allowEither,toolArguments,fromArtifactIndexes,fromReview,expectConflict,repeatMerge,artifactInputs,...flat}=action;
    const parameters=toolArguments??flat;
    if(artifactInputs)parameters.artifacts=artifactInputs.map(name=>inputs[name]);
    if(referenceFile){
      const reply=JSON.parse(await readFile(referenceFile,'utf8'));
      parameters[referenceParam??'to']=JSON.parse(reply[0].text).memberId;
    }
    if(referenceFiles)parameters.members=await Promise.all(referenceFiles.map(async file=>
      JSON.parse(JSON.parse(await readFile(file,'utf8'))[0].text).memberId));
    if(fromArtifactIndexes){
      const refs=fromArtifactIndexes.map(index=>delegatedArtifacts[index]);
      if(refs.some(ref=>!ref))throw Error('Missing delegated artifact.');
      if(name==='knotu_merge_artifacts')parameters.artifacts=refs;
      else parameters.inputs={base_artifact:refs.length===1?refs[0]:refs};
    }
    if(fromReview){
      if(inputs.reviewFeedback!=='缺少边界检查'||!inputs.previousArtifact?.sha)throw Error('Previous review did not reach the supervisor.');
      parameters.inputs={base_artifact:inputs.previousArtifact};
    }
    const result=await client.callTool({name,arguments:parameters});
    if(name==='knotu_merge_artifacts'&&!result.isError){
      const reply=JSON.parse(result.content[0].text);
      if(expectConflict){
        if(reply.status!=='conflict'||!reply.conflictFiles.includes(expectConflict))throw Error('Expected merge conflict.');
      }else if(reply.status==='merged'){
        if(repeatMerge&&data.artifact?.sha!==reply.artifact.sha)throw Error('Repeat merge returned a different SHA.');
        data.artifact=reply.artifact;
      }
      else throw Error('Expected merged artifact.');
    }
    if(!allowEither&&(Boolean(result.isError)!==Boolean(expectError)||expectError&&!JSON.stringify(result.content).includes(expectError)))
      throw Error('Unexpected '+name+' result: '+JSON.stringify(result.content));
    if(resultFile)await writeFile(resultFile,JSON.stringify(result.content));
  };
  if(prompt.includes('[parallel-tools]'))await Promise.all(matching.map(call));
  else for(const action of matching)await call(action);
  const barrier=(afterDelegation?/\[after-resume-tools=([^\]]+)\]/:/\[after-tools=([^\]]+)\]/).exec(prompt)?.[1];
  if(barrier){
   const deadline=Date.now()+20000;
   while(Date.now()<deadline){
    try{await access(barrier);break}catch(error){if(error.code!=='ENOENT')throw error}
    await new Promise(resolve=>setTimeout(resolve,20));
   }
  }
  const waitForDelegates=matching.some(action=>['knotu_delegate','knotu_spawn','knotu_convene','knotu_ask'].includes(action.name)&&!action.expectError);
  if(!afterDelegation&&prompt.includes('用 knotu_delegate 分别向固定成员')){
   const advertised=(await client.listTools()).tools.find(tool=>tool.name==='knotu_delegate');
   for(const id of advertised.inputSchema.properties.to.enum){
    const reply=await client.callTool({name:'knotu_delegate',arguments:{to:id,task:'检查本次目标并报告'}});
    if(reply.isError)throw Error(JSON.stringify(reply.content));
   }
  }
  if(!messageTurn&&!waitForDelegates&&(!prompt.includes('[remind]')||prompt.includes('提交提醒'))){
   const assignment=prompt.match(/委托任务 ([a-f0-9-]+)/)?.[1];
   const summary=prompt.includes('必须提供 context_summary')?{context_summary:'短摘要 '+task}:{};
   const result=prompt.includes('[reply]')&&assignment
     ? await client.callTool({name:'knotu_reply',arguments:{delegation_id:assignment,result:data,...summary}})
     : await client.callTool({name:'knotu_submit',arguments:{fields:data,done:output.done,cursor:output.cursor,...summary}});
   if(result.isError)throw Error(JSON.stringify(result.content));
  }
 }finally{await client.close();}
}
if(format==='antigravity' && prompt.includes('[fallback-submit]')){
 const advertised=prompt.match(/可调用 (?:'([^'\r\n]+\/knotu-tool\.mjs)'|(\S+\/knotu-tool\.mjs))/);
 const launcher=advertised?.[1]??advertised?.[2];
 if(!prompt.includes('knotu-tool.mjs'))throw Error('Missing temporary tool launcher');
 const settings=JSON.parse(value('--settings'));
 if(!settings.permissions.allow.some(rule=>rule.includes('knotu_submit')))throw Error('Missing scoped allow rule');
 async function invoke(name,parameters){
  const helperArgs=[name,'--base64',Buffer.from(JSON.stringify(parameters)).toString('base64url')];
  if(!prompt.includes('[detached-helper]'))return execFileSync(launcher,helperArgs,{encoding:'utf8'});
  const helper=spawn(launcher,helperArgs,{detached:true,stdio:['ignore','pipe','pipe']});
  let output='';
  helper.stdout.on('data',chunk=>output+=chunk);
  helper.stderr.on('data',chunk=>output+=chunk);
  const [code]=await once(helper,'close');
  if(code!==0)throw Error(output);
  return output;
 }
 const afterDelegation=prompt.includes('已完成的委托');
 const requests=[...prompt.matchAll(/\[tool=([A-Za-z0-9_-]+)\]/g)].map(match=>JSON.parse(Buffer.from(match[1],'base64url')))
   .filter(action=>Boolean(action.afterDelegation)===afterDelegation);
 for(const {name,afterDelegation:_,...parameters} of requests){
  const reply=JSON.parse(await invoke(name,parameters));
  if(reply.error)throw Error(reply.error);
 }
 if(!requests.some(action=>action.name==='knotu_delegate')&&!requests.some(action=>action.name==='knotu_submit')){
  if(!(await invoke('knotu_submit',{fields:data})).includes('已提交'))throw Error('Fallback tool submission rejected');
 }
}
if(prompt.includes('[credential-probe]')){
 const mcpConfig=value('--mcp-config');
 const path=mcpConfig?JSON.parse(await readFile(mcpConfig,'utf8')).mcpServers.knotu.args.at(-1):
  JSON.parse(args.find(arg=>arg.startsWith('mcp_servers.knotu.args=')).split('=').slice(1).join('=')).at(-1);
 const {token}=JSON.parse(await readFile(path,'utf8'));
 const argv=process.platform==='linux'?await readFile('/proc/self/cmdline','utf8'):args.join(' ');
 if(argv.includes(token))throw Error('Capability appeared in process arguments');
 await writeFile(join(process.cwd(),'credential-probe.json'),JSON.stringify({path,token}));
}
let answer = free?'续接 '+history.length+' : '+prompt:prompt.includes('[invalid]') ? 'invalid JSON' : '\x60\x60\x60json\n' + JSON.stringify(output) + '\n\x60\x60\x60';
if(finalQuestion||finalConsultation||finalAsk||poolOutput)answer=JSON.stringify(finalQuestion??finalConsultation??finalAsk??poolOutput);
if (planning && inputs.protocol === 1 && inputs.turn.requestKey.startsWith('repair-json') && !inputs.repair) answer = 'invalid JSON';
if (planning&&inputs.protocol===1&&inputs.turn.requestKey==='repair-diagnostic'&&!inputs.repair)
 answer='Authorization: Bearer fake-sensitive-credential\n'+'中'.repeat(7000);
if(planning&&inputs.protocol===1&&inputs.turn.requestKey==='repair-diagnostic'&&inputs.repair&&process.env.FAKE_PLANNING_REPAIR_GATE){
 const gate=process.env.FAKE_PLANNING_REPAIR_GATE;
 await writeFile(gate+'.started','repair received its request');
 for(let attempt=0;attempt<500&&!existsSync(gate);attempt++)await new Promise(resolve=>setTimeout(resolve,10));
}
if (planning&&inputs.protocol===1&&inputs.turn.requestKey.startsWith('replay-')){
 const label=inputs.turn.requestKey.slice('replay-'.length);
 const captured=JSON.parse(await readFile(new URL('./real-planning-replies.json',import.meta.url),'utf8'));
 answer=captured[label];
 if(typeof answer!=='string')throw Error('Unknown recorded model reply');
 if(label==='claudeDraftRetry'&&inputs.repair){
  if(inputs.repair.path!=='$.change.nodes[2].pairMode'||inputs.repair.value!=='latest')
   throw Error('repair did not identify the rejected join pairing');
  console.error('repair fixture stopped before answering');
  process.exit(2);
 }
}
if(deepCode&&format==='antigravity'&&process.env.FAKE_DEEP==='json')answer=JSON.stringify({code:deepCode});
if (planning) {
  const safe = format === 'codex' ? args.includes('read-only') && args.includes('shell_tool')
    : format === 'claude' ? args.includes('--strict-mcp-config') && args.includes('--tools')
      : args.includes('plan') && args.includes('--sandbox');
  if (!safe || !process.cwd().endsWith('planning')) throw Error('plan must use the isolated adapter');
}
if(!planning&&!poolItem){
 await mkdir(dirname(path),{recursive:true});
 history.push(prompt);
 await writeFile(path,JSON.stringify(history));
}
if (format === 'codex') {
 if(planning){
  await writeFile(value('--output-last-message'),answer);
  console.log('fake codex stdout');
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:5,output_tokens:3}}));
 }else{
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:answer}}));
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:5,output_tokens:3}}));
 }
} else if (format === 'claude') {
 if(!planning)console.log(JSON.stringify({type:'assistant',session_id:id,message:{content:[{type:'text',text:answer}]}}));
 console.log(JSON.stringify({type:'result',subtype:'success',result:answer,usage:{input_tokens:5,output_tokens:3}}));
} else console.log(JSON.stringify({event:'result',result:{conversation_id:id,status:'SUCCESS',response:answer,usage:{input_tokens:5,output_tokens:3}}}));
