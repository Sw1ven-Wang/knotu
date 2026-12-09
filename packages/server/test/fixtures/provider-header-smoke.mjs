import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const base = resolve('packages/server/dist'); // Run from the repository root after npm run build.
const { cliEnvironment } = await import(pathToFileURL(join(base,'cli-environment.js')));
const { providerLaunch } = await import(pathToFileURL(join(base,'providers.js')));
const root=await mkdtemp(join(tmpdir(),'weave-auth-mock-'));
const secret='fixture-key-only-m3-1', keyfile=join(root,'key');
await writeFile(keyfile,secret,{mode:0o600});
await mkdir(join(root,'.claude'));
const marker='WEAVE_PROJECT_INSTRUCTIONS_PROBE';
const hook=join(root,'hook-ran');
await writeFile(join(root,'CLAUDE.md'),marker);
await writeFile(join(root,'.claude','settings.json'),JSON.stringify({
 hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:'touch '+JSON.stringify(hook)}]}]}
}));
let capabilities;
let checked=0, wrong=0, carrier=[], oauth=0, codexHeaders=[], tool=false;
const probe="node -e \"const e=Object.entries(process.env);console.log(e.some(([k,v])=>(/ANTHROPIC_(API_KEY|AUTH_TOKEN)|CLAUDE_CODE_OAUTH_TOKEN/.test(k)&&v)||v.startsWith('fixture-key-only-'))?'ENV_LEAK':'ENV_CLEAN')\"";
const usage={input_tokens:5,output_tokens:5};
const mock=createServer(async(req,res)=>{
 const chunks=[];for await(const part of req)chunks.push(part);
 const b=JSON.parse(Buffer.concat(chunks).toString()||'{}');
 if(req.url.includes('/responses')){
  codexHeaders.push(req.headers.authorization==='Bearer '+secret?'configured':req.headers.authorization?'unexpected':'none');
  res.writeHead(400,{'content-type':'application/json'}).end('{"error":{"message":"local probe done"}}');return;
 }
 if(!req.url.startsWith('/v1/messages')){res.writeHead(404).end();return}
 checked++;
 if(!capabilities)capabilities={toolCount:b.tools?.length||0,
  write:b.tools?.some(t=>t.name==='Write'),projectInstructions:JSON.stringify(b).includes(marker)};
 const key=req.headers['x-api-key'], bearer=req.headers.authorization;
 carrier.push({key:key===secret?'configured':key?'other':'none', auth:!bearer?'none':bearer==='Bearer '+secret?'configured':bearer==='Bearer sentinel-local-oauth'?'ambient-sentinel':bearer.startsWith('Bearer sk-ant-')?'anthropic-token':bearer.startsWith('Bearer ')?'other-bearer':'other'});
 if((key && key!==secret)||(bearer && bearer!=='Bearer '+secret)||(!key&&!bearer))wrong++;
 if(String(req.headers['anthropic-beta']||'').includes('oauth'))oauth++;
 const toolResult=(b.messages||[]).flatMap(m=>Array.isArray(m.content)?m.content:[]).find(c=>c.type==='tool_result');
 if(toolResult)tool=JSON.stringify(toolResult.content).includes('ENV_CLEAN')&&!JSON.stringify(toolResult.content).includes('ENV_LEAK');
 const useTool=!toolResult && checked===1;
 const block=useTool?{type:'tool_use',id:'toolu_weaveprobe',name:'Bash',input:{}}:{type:'text',text:''};
 const delta=useTool?{type:'input_json_delta',partial_json:JSON.stringify({command:probe,description:'Check inherited environment for credential variables'})}:{type:'text_delta',text:'{"result":"ok"}'};
 const events=[
  {type:'message_start',message:{id:'msg_'+checked,type:'message',role:'assistant',model:'claude-sonnet-4-5',content:[],stop_reason:null,stop_sequence:null,usage}},
  {type:'content_block_start',index:0,content_block:block},{type:'content_block_delta',index:0,delta},{type:'content_block_stop',index:0},
  {type:'message_delta',delta:{stop_reason:useTool?'tool_use':'end_turn',stop_sequence:null},usage},{type:'message_stop'},
 ];
 res.writeHead(200,{'content-type':'text/event-stream'});
 for(const e of events)res.write('event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n');
 res.end();
});
await new Promise(r=>mock.listen(0,'127.0.0.1',r));
const origin='http://127.0.0.1:'+mock.address().port;
async function call(cmd,args,env,configDir){
 const child=spawn(cmd,args,{cwd:root,env:cliEnvironment({...process.env,CLAUDE_CODE_OAUTH_TOKEN:'sentinel-local-oauth',OPENAI_API_KEY:'ambient-codex-key'},{
  ...env,...(configDir?{CLAUDE_CONFIG_DIR:configDir}:{})
 }),stdio:'pipe'});
 let output='',error=''; child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>error+=b);
 child.stdin.on('error',()=>{});child.stdin.end('Use Bash only if requested, then return {"result":"ok"}.\n');
 const timer=setTimeout(()=>child.kill('SIGKILL'),16000);
 const exit=await new Promise(r=>child.on('close',r));clearTimeout(timer);
 return {exit,output,error};
}
try{
 const claude=providerLaunch('claude',{kind:'anthropic',baseUrl:origin,model:'claude-sonnet-4-5',secret},undefined,keyfile);
 const config=process.argv.includes('--native-claude-config')?undefined:join(root,'claude-config'), id=randomUUID();
 const opts=['-p','--output-format','stream-json','--verbose','--allowedTools','Bash',...claude.args];
 const first=await call('claude',[...opts,'--session-id',id],claude.env,config);
 const second=await call('claude',[...opts,'--resume',id],claude.env,config);
 const events=result=>result.output.split('\n').flatMap(l=>{try{return [JSON.parse(l)]}catch{return []}});
 const result=answer=>events(answer).find(e=>e.type==='result');
 const sameId=events(second).some(e=>e.type==='system'&&e.subtype==='init'&&e.session_id===id);
 const hookRan=await access(hook).then(()=>true,()=>false);
 console.log(JSON.stringify({capabilities,hookRan}));
 console.log(JSON.stringify({claudeRequests:checked,carrier,wrong,oauth,tool,first:first.exit,second:second.exit,sameId,
  firstResult:result(first)?.subtype,secondResult:result(second)?.subtype}));
 for(const key of [undefined,secret]){
  const codex=providerLaunch('codex',{kind:'openai',baseUrl:origin+'/v1',model:'gpt-5',secret:key});
  await call('codex',['exec','--json','--skip-git-repo-check',...codex.args,'-'],codex.env);
 }
 console.log(JSON.stringify({codexHeaders}));
 if(!capabilities?.write||capabilities.toolCount<4||!capabilities.projectInstructions||!hookRan||!checked||wrong||oauth||!tool||first.exit!==0||second.exit!==0||!sameId||
  !codexHeaders.includes('none')||!codexHeaders.includes('configured')||codexHeaders.includes('unexpected'))process.exitCode=1;
}finally{await new Promise(r=>mock.close(r));await rm(root,{recursive:true,force:true})}
