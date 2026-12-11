import { cleanOrphanTurnTemps } from './turn-temp.js';
import { lockProject } from './project-lock.js';
import { redactObservability } from './cli-environment.js';
import { homeIsolationStatus, homeIsolationMessage } from './member-isolation.js';
import { Environment } from './environment.js';
import { Remedies } from './remedies.js';
import { collectHistory,previewStoredRuns,saveStoragePolicy,storagePolicy,storageUsage } from './git-history.js';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { adapters } from './adapters/index.js';
import type { Cli, Data, Field } from '@knotu/core';
import { Providers } from './providers.js';
import { TurnFiles } from './turn-files.js';
import { ProcessExecutionRunner } from './process-runner.js';
import { runnerEnvironment } from './runner-stdio.js';
import { Engine } from './engine.js';
import { configSnapshotIssue, projectConfigPreview, runProjectConfig } from './project-config.js';
import { configReview, confirmConfigChanges } from './config-review.js';
import { asObject, fields, graphFrom } from './graph.js';
import { cliIds } from './runner.js';
import { RunStream } from './run-stream.js';
import { cliDirectory } from './cli-directory.js';
import { PlanningInputError } from './planning-protocol.js';
import { loadWebAssets, webManifestPath } from './web-assets.js';
import { databasePath, HttpError, lockWorkspace, prepareDatabase, removeLegacyWorkspaceToken, Store } from './store.js';

const defaultWeb = fileURLToPath(new URL('../../../apps/web/', import.meta.url));
const maxBody = 2 * 1024 * 1024;
export type ServerOptions = { workspace: string; port?: number; maxCli?: number; database?: string; webRoot?: string; timeoutOverride?: number; environmentTimeout?: number; turnTimeoutSeconds?:number; idleTimeoutSeconds?:number; rateRetries?:number; retryDelayMs?:number; quotaProbes?:number; quotaDelayMs?:number; bootstrapTtlMs?:number; worktreeRetentionDays?:number; runnerProcess?:boolean; runnerEnv?:readonly string[] };

function secured(response: ServerResponse) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
}
function send(response: ServerResponse, status: number, value: unknown = null) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}
async function optionalBody(request:IncomingMessage){
  if(!request.headers['transfer-encoding']&&Number(request.headers['content-length']??0)===0)return {};
  return body(request);
}
async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') throw new HttpError(415, '请发送 JSON。');
  if (Number(request.headers['content-length']) > maxBody) throw new HttpError(413, '请求过大。');
  const chunks: Buffer[] = [];
  let bytes = 0, oversized = false;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBody) { oversized = true; break; }
    chunks.push(chunk);
  }
  if (oversized) { request.resume(); throw new HttpError(413, '请求过大。'); }
  try {
    return asObject(JSON.parse(Buffer.concat(chunks).toString('utf8'), (_key, value: unknown) => {
      if (typeof value === 'number' && !Number.isFinite(value)) throw Error('Invalid JSON number');
      return value;
    }));
  } catch { throw new HttpError(400, '请求 JSON 格式无效。'); }
}
function matchesToken(actual: string, token: string): boolean {
  const a = Buffer.from(actual), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}
function checkHost(request:IncomingMessage,port:number):string {
  const host=request.headers.host;
  const allowed=port===80?['127.0.0.1','localhost','127.0.0.1:80','localhost:80']:
    ['127.0.0.1:'+port,'localhost:'+port];
  if(!host||!allowed.includes(host))throw new HttpError(403,'Host 无效。');
  return new URL('http://'+host).origin;
}

const cookieName=(port:number)=>'knotu_session_'+port;
const loginRequired='请重新打开终端提供的 Knotu 引导地址。';

function checkBrowser(request:IncomingMessage,origin:string,websocket=false){
  if(request.socket.remoteAddress!=='127.0.0.1')throw new HttpError(403,'管理连接必须来自 127.0.0.1。');
  const read=['GET','HEAD'].includes(request.method??'');
  const sameOriginRead=!websocket&&read&&!request.headers.origin&&request.headers['sec-fetch-site']==='same-origin';
  if(request.headers.origin!==origin&&!sameOriginRead)throw new HttpError(403,'Origin 无效。');
  if(!websocket&&!read&&request.headers['x-knotu-request']!=='1')
    throw new HttpError(403,'缺少 Knotu 请求头。');
}

type BrowserSession={cookie:string;key:string};
function authorize(request:IncomingMessage,port:number,session:BrowserSession|undefined,websocket=false){
  const name=cookieName(port)+'=';
  const cookies=(request.headers.cookie??'').split(';').map(value=>value.trim()).filter(value=>value.startsWith(name));
  const key=websocket
    ? request.headers['sec-websocket-protocol']?.split(',').map(value=>value.trim()).find(value=>value.startsWith('session.'))?.slice(8)
    : request.headers['x-knotu-session'];
  if(!session||cookies.length!==1||typeof key!=='string'||!matchesToken(key,session.key)||
    !matchesToken(cookies[0].slice(name.length),session.cookie))throw new HttpError(401,loginRequired);
}

function insideDirectory(directory: string, path: string): boolean {
  const difference = relative(directory, path);
  return difference !== '..' && !difference.startsWith('..' + sep) && !isAbsolute(difference);
}

async function existingPath(path: string): Promise<string | undefined> {
  try { return await realpath(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

const unsafeWebRoot = 'Knotu 界面目录和构建产物必须位于工作区与隔离 worktree 之外。请从另一个可信安装目录启动 Knotu。';

export async function startServer(options: ServerOptions) {
  if(process.env.NODE_ENV!=='test'&&(process.env.VITEST||Object.keys(process.env).some(key=>key.startsWith('KNOTU_TEST_CLI_'))))
    throw Error('测试服务必须设置 NODE_ENV=test 并使用 KNOTU_TEST_CLI_* 假 CLI。');
  const workspace = await realpath(options.workspace);
  if (!(await stat(workspace)).isDirectory()) throw Error('请选择存在的工作区目录。');
  const requestedSlots=options.maxCli??2;
  const maxCli=options.runnerProcess?1:requestedSlots;
  if(options.runnerProcess)runnerEnvironment(process.env,options.runnerEnv);
  else if(options.runnerEnv?.length)throw Error("--runner-env 需要 --runner-process。");
  const {turnTimeoutSeconds=1800,idleTimeoutSeconds=300,rateRetries=2,retryDelayMs=1000,quotaProbes=4,quotaDelayMs=60_000}=options;
  for(const [value,min,max] of [[turnTimeoutSeconds,1,86400],[idleTimeoutSeconds,0,86400],[rateRetries,0,6],[retryDelayMs,1,60000],[quotaProbes,0,12],[quotaDelayMs,1,86400000]])
    if(!Number.isSafeInteger(value)||value<min||value>max)throw Error('回合超时、空闲超时或限流重试上限无效。');
  if (!Number.isSafeInteger(requestedSlots) || requestedSlots < 1) throw Error('并发上限必须为正整数。');
  const webRoot = await realpath(resolve(options.webRoot ?? defaultWeb));
  const defaultDatabase=databasePath(workspace);
  const staticPaths = [webRoot, join(webRoot, 'vendor'), join(webRoot, 'vendor', 'knotu-core.js'), webManifestPath];
  const staticLocations = (await Promise.all(staticPaths.map(existingPath))).filter(path => path !== undefined);
  await mkdir(dirname(defaultDatabase),{recursive:true,mode:0o700});
  const stateDirectory = await realpath(dirname(defaultDatabase));
  // Each workspace's registered isolation trees live beneath its own state root.
  if (staticLocations.some(path => insideDirectory(workspace, path) ||
    /^[a-f0-9]{64}\.sqlite\.work$/.test(relative(stateDirectory, path).split(sep)[0]))) {
    throw Error(unsafeWebRoot);
  }
  let database = options.database ?? defaultDatabase;
  const unlockProject=lockProject(workspace);
  let unlockDatabase:()=>void;
  try{
    if(database!==':memory:'){
      prepareDatabase(database);
      // Windows TEMP and explicit DB paths can use an 8.3 alias. The Runner grants
      // private directories by their canonical spelling.
      if(process.platform==='win32')database=await realpath(database);
    }
    unlockDatabase=lockWorkspace(database);
  }catch(error){unlockProject();throw error;}
  const release=()=>{try{unlockDatabase();}finally{unlockProject();}};
  let store: Store;
  let worktreeRetentionDays:number;
  let webAssets: Awaited<ReturnType<typeof loadWebAssets>>;
  try {
    store = new Store(database);
    try {
      for (const {path} of store.db.prepare('SELECT path FROM worktrees').all()) {
        const registered = await existingPath(String(path));
        if (registered && staticLocations.some(location => insideDirectory(registered, location))) {
          throw Error(unsafeWebRoot);
        }
      }
      webAssets = await loadWebAssets(webRoot);
      removeLegacyWorkspaceToken(database);
      worktreeRetentionDays=store.retentionDays(options.worktreeRetentionDays).effective;
      store.saveRetentionDays(worktreeRetentionDays);
    } catch (error) { store.db.close(); throw error; }
  } catch (error) { release(); throw error; }
  const sessions=new Map<string,BrowserSession>();
  let nonce=randomBytes(32).toString('base64url'), expires=0;
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024,
    handleProtocols: protocols => protocols.has('knotu') ? 'knotu' : false });
  const providers = new Providers(store, database === ':memory:' ? join(workspace,'.knotu-secrets') : database+'.secrets');
  const turnFiles = new TurnFiles(database===':memory:'?join(stateDirectory,randomUUID()+'.turns'):database+'.turns');
  const protectedPaths:string[]=[];
  if(database!==':memory:'&&resolve(database)!==defaultDatabase)
    protectedPaths.push(...['','.token','.owner*','-journal','-wal','-shm'].map(suffix=>resolve(database+suffix)));
  const engine = new Engine(store, workspace, maxCli, event => stream.publish(event), providers, turnFiles, options.timeoutOverride,join(stateDirectory,basename(defaultDatabase)+'.work'),protectedPaths,()=>[...sessions.values()].flatMap(({cookie,key})=>[cookie,key]),{turnTimeoutMs:turnTimeoutSeconds*1000,idleTimeoutMs:idleTimeoutSeconds*1000,rateRetries,retryDelayMs,quotaProbes,quotaDelayMs},worktreeRetentionDays,undefined,options.runnerProcess,id=>stream.changed(id),options.runnerEnv);
  const stream:RunStream=new RunStream(store,()=>engine.streamView());
  const environment=new Environment(workspace,dirname(database===':memory:'?defaultDatabase:resolve(database)),providers,maxCli,
    options.environmentTimeout,()=>engine.clis.enabled,()=>engine.staticIsolation);
  const remedies=new Remedies(environment,engine,database,options.database===undefined?dirname(database):undefined);
  let port = options.port ?? 4777, closing = false, ready = false;

  function rejectAgentPeer(request:IncomingMessage){
    const owner=engine.managementPeer(request.socket.remotePort??0,port);
    if(owner){
      store.securityEvent(owner,'疑似 Agent 调用管理接口');
      throw new HttpError(403,'Agent 回合不可调用管理接口。');
    }
  }

  async function api(request: IncomingMessage, response: ServerResponse, pathname: string) {
    const method = request.method, [, , resource, id, action, child, extra] = pathname.split('/');
    const artifactContent=resource==='runs'&&id&&action==='artifacts'&&child&&extra==='content'&&pathname.split('/').length===7;
    const interactionDiff=resource==='runs'&&id&&action==='interactions'&&child&&extra==='diff'&&pathname.split('/').length===7;
    if (extra !== undefined&&!artifactContent&&!interactionDiff) throw new HttpError(404, 'API 不存在。');
    if (resource === 'status' && !id && method === 'GET') {
      const capabilities=engine.capabilities();
      return send(response, 200, { workspace, gitWorkspace:Boolean(await engine.worktrees.baseline()), tools: await engine.detected(), enabledClis:engine.clis.enabled, cliDirectory:cliDirectory(engine.clis.enabled,cli=>engine.runner.available(cli),capabilities), plannerVersion: 1, runStreamVersion:1, maxCli, runnerMode:options.runnerProcess?'process':'in-process', turnPeerVerified:process.platform==='linux', capabilities,
      homeIsolation:Object.fromEntries(engine.clis.enabled.map(cli=>[cli,Object.fromEntries(
        (['read-only','workspace-write','workspace-write-no-shell','full'] as const).map(permission=>{
          const status=homeIsolationStatus(cli,permission,engine.staticIsolation);
          return [permission,{status,summary:homeIsolationMessage(status)}];
        }))])) });
    }
    const query=new URL(request.url??'/', 'http://127.0.0.1').searchParams;
    if(resource==='config-preview'&&id===undefined&&method==='GET'){
      const sessionId=query.get('session'),runId=query.get('run'),path=query.get('path');
      const session=sessionId?await engine.reviewTakeoverConfig(sessionId):undefined;
      const launch=session?undefined:await engine.reviewLaunchConfig();
      const review=session??(runId?
        configReview(store,runProjectConfig(store.run(runId)).snapshot,launch!.snapshot):launch!.review);
      if((session?.inFlight??launch?.review.inFlight)||review.revision!==query.get('revision'))
        throw new HttpError(409,'项目配置已变化，请重新查看。');
      const change=review.changes.find(item=>item.path===path);
      if(!change)throw new HttpError(404,'找不到这项配置变更。');
      const root=sessionId?engine.sessions.get(sessionId).cwd??workspace:workspace;
      const [before,after]=await Promise.all([projectConfigPreview(root,change.from,store.projectConfigExcluded,true),
        projectConfigPreview(root,change.to,store.projectConfigExcluded)]);
      return send(response,200,redactObservability({before,after},[...providers.allSecrets(),...Array.from(sessions.values())
        .flatMap(({cookie,key})=>[cookie,key])]));
    }
    if(resource==='run-stream'&&id&&action===undefined&&method==='GET')return send(response,200,stream.snapshot(id));
    if(artifactContent){
      if(method!=='GET')throw new HttpError(404,'API 不存在。');
      const {content,name}=await engine.artifacts.content(id,child);
      const download=query.get('download')==='1';
      const filename=encodeURIComponent(name).replace(/[!'()*]/g,char=>'%'+char.charCodeAt(0).toString(16));
      response.writeHead(200,{
        'Content-Type':download?'application/octet-stream':'text/plain; charset=utf-8',
        'Content-Disposition':(download?'attachment':'inline')+"; filename*=UTF-8''"+filename,
        'X-Content-Type-Options':'nosniff','Cache-Control':'no-store','Content-Length':content.length,
      });
      response.end(content);
      return;
    }
    if(resource==='settings'&&id==='isolation'&&!action&&(method==='GET'||method==='PUT')){
      if(method==='PUT'){
        const data=await body(request);
        if(Object.keys(data).length!==1||typeof data.staticIsolation!=='boolean')
          throw new HttpError(400,'请指定静态节点隔离开关。');
        engine.setStaticIsolation(data.staticIsolation);
        environment.invalidate();
      }
      return send(response,200,{staticIsolation:engine.staticIsolation});
    }
    if(resource==='settings'&&id==='clis'&&!action){
      if(method==='PUT'){
        const data=await body(request);
        if(Object.keys(data).length!==2||!cliIds.includes(data.cli as Cli)||typeof data.enabled!=='boolean')
          throw new HttpError(400,'请选择 CLI 并指定启用状态。');
        engine.clis.set(data.cli as Cli,data.enabled);
        environment.invalidate();
      }
      if(method==='GET'||method==='PUT')return send(response,200,{enabledClis:engine.clis.enabled});
    }
    if(resource==='environment'){
      if(id==='worktrees'&&!action){
        if(method==='GET')return send(response,200,await engine.worktrees.maintenance());
        if(method==='POST'){
          const data=await body(request);
          if(data.confirmed!==true||typeof data.path!=='string')throw new HttpError(400,'请确认回收隔离工作区。');
          await engine.worktrees.cleanupOne(data.path,true);
          return send(response,200,{ok:true});
        }
      }
      if(!id&&method==='GET'){
        const force=query.get('refresh')==='1';
        if(query.get('stream')==='1'){
          response.writeHead(200,{'Content-Type':'application/x-ndjson; charset=utf-8','Cache-Control':'no-store'});
          const result=await remedies.scan(force,event=>{
            if(!response.destroyed)response.write(JSON.stringify(event)+'\n');
          });
          if(!response.destroyed){
            response.write(JSON.stringify({type:'remedies',checks:result.checks,repairs:result.repairs,enabledClis:result.enabledClis})+'\n');
            response.end(JSON.stringify({type:'deep',results:result.deep})+'\n');
          }
          return;
        }
        return send(response,200,await remedies.scan(force));
      }
      if(id==='batches'&&!child&&method==='POST'){
        const data=await body(request);
        if(!action)return send(response,201,await remedies.createBatch(data));
        if(action==='run'){
          if(query.get('stream')!=='1')return send(response,200,await remedies.runBatch(data));
          const emit=(event:unknown)=>{
            if(response.destroyed)return;
            if(!response.headersSent)response.writeHead(200,{'Content-Type':'application/x-ndjson; charset=utf-8'});
            response.write(JSON.stringify(event)+'\n');
          };
          const result=await remedies.runBatch(data,emit);
          emit({type:'end',result});
          if(!response.destroyed)response.end();
          return;
        }
      }
      if(id==='repairs'&&!action&&method==='GET')return send(response,200,remedies.history());
      if(id==='repair'&&!action&&method==='POST')return send(response,200,await remedies.apply(await body(request)));
      if(id==='deep'&&!action&&method==='GET')return send(response,200,engine.deepResults());
    }
    if (resource === 'providers') {
      if (!id && method === 'GET') return send(response,200,providers.list());
      if (!id && method === 'POST') {const value=providers.save(await body(request));environment.invalidate();return send(response,201,value);}
      if (id && !action && method === 'PUT') {const value=providers.save(await body(request),id);environment.invalidate();return send(response,200,value);}
      if (id && !action && method === 'DELETE') {providers.remove(id);environment.invalidate();return send(response,200,{id});}
    }
    if(resource==='settings'&&!action){
      if(id==='retention'&&method==='GET')return send(response,200,storagePolicy(store));
      if(id==='retention'&&method==='PUT')return send(response,200,saveStoragePolicy(store,await body(request)));
      if(id==='pricing'&&method==='GET')return send(response,200,engine.usage.pricing());
      if(id==='pricing'&&method==='PUT')return send(response,200,engine.usage.setPricing((await body(request)).rules));
    }
    if(resource==='environment'&&id==='storage'&&!action&&method==='GET')
      return send(response,200,await storageUsage(store,engine.worktrees,engine.artifacts.blobsRoot));
    if(resource==='environment'&&id==='gc'&&!action&&method==='GET')
      return send(response,200,previewStoredRuns(store,query.get('workflow')??undefined));
    if(resource==='environment'&&id==='gc'&&!action&&method==='POST')
      return send(response,200,await engine.collectStorage());
    if(resource==='usage'&&!id&&method==='GET')return send(response,200,engine.usage.view());
    if (resource === 'sessions' && id) {
      if (action === 'turns' && !child && method === 'GET') return send(response,200,engine.sessions.turns(engine.sessions.get(id),query.get('before')??undefined));
      if(action==='trust-project-config'&&!child&&method==='GET')
        return send(response,200,await engine.reviewTakeoverConfig(id));
      if(action==='trust-project-config'&&!child&&method==='POST'){
        const data=await body(request);
        return send(response,200,await engine.configureTakeover(id,data.mode,data.revision));
      }
      if (action === 'takeover' && !child && method === 'POST') {
        const data=await body(request);
        if(typeof data.prompt!=='string')throw new HttpError(400,'对话内容无效。');
        return send(response,202,await engine.takeover(id,data.prompt));
      }
    }
    if (resource === 'dispatches' && id && !child && method === 'GET' && ['events','prompts'].includes(action??'')) {
      if (!store.dispatch(id)) throw new HttpError(404,'找不到派发。');
      if(action==='prompts')return send(response,200,engine.eventLog.prompts(id));
      const after=query.has('after')?Number(query.get('after')):undefined;
      const before=query.has('before')?Number(query.get('before')):undefined;
      const tail=query.has('tail')?Number(query.get('tail')):undefined;
      if([before,after,tail].some(value=>value!==undefined&&(!Number.isSafeInteger(value)||value<0))||
        before!==undefined&&after!==undefined||tail!==undefined&&(tail<1||tail>200))throw new HttpError(400,'事件游标无效。');
      if(tail===undefined&&before===undefined)return send(response,200,engine.sessions.events(id,after??0));
      return send(response,200,engine.eventLog.page(id,{after,before,tail}));
    }
    if (resource === 'workflows') {
      if (id && action === 'planning' && !extra) {
        if (!child && method === 'GET') return send(response,200,engine.planning.get(id,query.get('sessionId')??undefined,
          query.get('beforeTurnId')??undefined,query.get('diagnosticTurnId')??undefined));
        if (!child && method === 'POST') return send(response,201,engine.planning.create(id,await body(request)));
        if (!child && method === 'DELETE') return send(response,200,engine.planning.cancel(id,await body(request),true));
        if (child === 'turns' && method === 'POST') return send(response,202,await engine.planning.input(id,await body(request)));
        if (child === 'confirm-intent' && method === 'POST') return send(response,202,await engine.planning.confirmIntent(id,await body(request)));
        if (child === 'draft' && method === 'PATCH') return send(response,200,await engine.planning.editDraft(id,await body(request)));
        if (child === 'confirm-structure' && method === 'POST') return send(response,200,await engine.planning.confirmStructure(id,await body(request)));
        if (child === 'active-turn' && method === 'DELETE') return send(response,200,engine.planning.cancel(id,await body(request)));
      }
      if (id && action === 'sessions' && child && method === 'GET') return send(response,200,engine.sessions.list(id,child,query.get('before')??undefined));
      if(id&&action==='usage'&&!child&&method==='GET'){
        store.workflow(id);
        return send(response,200,engine.usage.view({workflowId:id}));
      }
      if (!id && method === 'GET') return send(response, 200, store.listWorkflows());
      if (!id && method === 'POST') {
        const data = await body(request), graph = graphFrom(data.graph);
        const workflowId = randomUUID();
        return send(response, 201, { ...store.saveWorkflow(graph, workflowId, true), graph: { ...graph, uid: workflowId } });
      }
      if (id && !action) {
        if (method === 'GET') {
          const row = store.workflow(id);
          return send(response, 200, { id, pinned: Boolean(row.pinned), versionId: row.version_id,
            versionNumber:store.versionNumber(id,row.version_id),graph:JSON.parse(row.graph_json) });
        }
        if (method === 'PUT') {
          const data = await body(request);
          return send(response, 200, store.saveWorkflow(graphFrom(data.graph), id, false, version(data.versionId)));
        }
        if (method === 'PATCH') {
          const data = await body(request);
          if (typeof data.pinned === 'boolean') { store.pin(id, data.pinned); return send(response, 200, { id, pinned: data.pinned }); }
          const row = store.workflow(id), graph = graphFrom({ ...JSON.parse(row.graph_json), name: data.name });
          return send(response, 200, store.saveWorkflow(graph, id, false, version(data.versionId)));
        }
        if (method === 'DELETE') { await engine.removeWorkflow(id); return send(response, 200, { id }); }
      }
      if(id&&action==='collect-history'&&!child&&method==='POST'){
        const data=await body(request);
        if(typeof data.includeResults!=='boolean')throw new HttpError(400,'请指定是否删除结果分支。');
        return send(response,200,await engine.worktrees.withPath(workspace,()=>engine.worktrees.withPath(engine.artifacts.blobsRoot,()=>
          collectHistory(store,workspace,id,data.includeResults as boolean,{blobsRoot:engine.artifacts.blobsRoot}))));
      }
      if(id&&action==='preflight'&&!child&&method==='POST'){
        const result = await remedies.preflight(id,query.get('refresh')==='1');
        const restrictedNodes=store.version(result.versionId).nodes.flatMap(node=>
          node.type==='agent'&&adapters[node.cli]?.restrictedProject==='read-only'&&
          (node.permission!=='read-only'||node.reviewTests)?[{id:node.id,name:node.name,cli:node.cli}]:[]);
        return send(response,200,{...result,projectConfig:{...(await engine.reviewLaunchConfig()).review,restrictedNodes},versionNumber:store.versionNumber(id,result.versionId),
          pendingDraft:engine.planning.hasPendingDraft(id)});
      }
      if (id && action === 'runs' && !child) {
        if (method === 'GET') return send(response, 200, store.listRuns(id));
        if(method==='POST'){
          if(query.has('draft')||query.has('version')&&query.get('version')!==store.workflow(id).version_id)
            throw new HttpError(409,'只能运行当前正式版本。');
          if(query.has('preflight')){
            const versionId=store.workflow(id).version_id;
            if(query.get('preflight')!==versionId)throw new HttpError(409,'画布已更新，请重新执行运行前检查。');
            const check=await remedies.preflight(id);
            if(check.blocked)return send(response,422,{error:'运行前检查发现阻止启动的问题。',...check});
            if(store.workflow(id).version_id!==versionId)throw new HttpError(409,'画布已更新，请重新执行运行前检查。');
          }
          const input=await optionalBody(request);
          if(input.projectConfigRevision!==undefined&&typeof input.projectConfigRevision!=='string')
            throw new HttpError(400,'项目配置版本无效。');
          const mode=input.projectConfigMode??'trust';
          if(mode!=='trust'&&mode!=='restricted')throw new HttpError(400,'项目配置选择无效。');
          const projectConfig=typeof input.projectConfigRevision==='string'?{revision:input.projectConfigRevision,mode} as const:undefined;
          return send(response,201,await engine.start(id,query.get('preflight')??query.get('version')??undefined,projectConfig));
        }
      }
    }
    if (resource === 'runs' && id) {
      if(interactionDiff&&method==='GET')return send(response,200,await engine.humanRequests.diff(id,child));
      if(action==='interactions'&&child&&extra===undefined&&method==='POST')
        return send(response,200,engine.decideInteraction(id,child,await body(request)));
      if(action==='graph'&&!child&&method==='GET'){
        const run=store.run(id);
        return send(response,200,{versionId:run.workflow_version_id,graph:store.version(run.workflow_version_id)});
      }
      if(!action&&method==='DELETE'){await engine.removeRun(id);return send(response,200,{id});}
      if (!action && method === 'GET') {
        await engine.refreshConflict(id);
        await engine.reconcileTerminatedPublication(id);
        return send(response,200,engine.view(id));
      }
      if(action==='team-template'&&!child&&method==='POST')return send(response,201,engine.planning.extractTeam(id));
      if(action==='resolve-conflict'&&!child&&method==='POST')return send(response,200,await engine.resolveConflict(id,(await body(request)).node));
      if(action==='result'&&!child&&method==='GET'){
        const row=store.run(id), release=engine.artifacts.releaseView(id);
        if(!release)throw new HttpError(404,'找不到发布结果。');
        return send(response,200,{...release,base:row.base_sha,stat:await engine.artifacts.diff(row,release.sha,true),diff:await engine.artifacts.diff(row,release.sha)});
      }
      if(action==='merge-result'&&!child&&method==='POST')return send(response,200,await engine.mergeRelease(id,(await body(request)).mode));
      if (action === 'logs' && !child && method === 'GET') { store.run(id); return send(response, 200, store.logs(id, true)); }
      if (action === 'dispatches' && !child && method === 'GET') { store.run(id); return send(response, 200, store.dispatches(id)); }
      if(action==='terminate'&&!child&&method==='POST')return send(response,200,await engine.terminate(id));
      if(action==='finish-rejected'&&!child&&method==='POST')return send(response,200,engine.finishRejected(id));
      if(action==='auto-resume'&&!child&&method==='POST'){
        const data=await body(request);
        if(Object.keys(data).length!==1||!Object.hasOwn(data,'at'))throw new HttpError(400,'请指定自动继续时间或取消。');
        return send(response,200,engine.setAutoResume(id,data.at));
      }
      if(action==='trust-project-config'&&!child&&method==='GET')
        return send(response,200,configReview(store,runProjectConfig(store.run(id)).snapshot,(await engine.reviewLaunchConfig()).snapshot));
      if(action==='trust-project-config'&&!child&&method==='POST'){
        const row=store.run(id);
        if(row.status==='done')throw new HttpError(409,'只能更新尚未结束的运行。');
        const {mode,revision}=await optionalBody(request);
        const {snapshot,review}=await engine.reviewLaunchConfig();
        if(store.run(id).status==='done')throw new HttpError(409,'只能更新尚未结束的运行。');
        if(review.incomplete&&mode!=='restricted')throw new HttpError(409,'配置扫描尚未完成。请选择受限模式。');
        if(review.inFlight&&mode!=='restricted')
          throw new HttpError(409,'共享工作区仍有写入回合。请等它结束后确认配置，或使用受限模式。');
        if((review.pending||review.requiresDecision||revision!==undefined)&&revision!==review.revision)throw new HttpError(409,'项目配置已变化，请重新查看差异。');
        if(mode!==undefined&&mode!=='trust'&&mode!=='restricted')throw new HttpError(400,'项目配置选择无效。');
        if(!snapshot||mode===undefined&&configSnapshotIssue(snapshot))
          throw new HttpError(422,(configSnapshotIssue(snapshot)??'无法读取当前项目配置。')+'请选择受限模式或明确确认当前状态。');
        store.transaction(()=>{
          store.db.prepare('UPDATE runs SET project_config=?,project_config_mode=? WHERE id=?')
            .run(snapshot,mode==='restricted'?'restricted':'trusted',id);
          if(mode!=='restricted')confirmConfigChanges(store,snapshot,true);
          store.log(id,[{title:'用户重新信任项目配置',output:[
            mode==='restricted'?'用户选择本次运行使用受限模式。':'用户确认了本次运行的共享工作区配置。',
            '快照版本 '+review.revision,configSnapshotIssue(snapshot)].filter(Boolean).join(' ')}]);
        });
        return send(response,200,engine.view(id));
      }
      if (action === 'pause' && !child && method === 'POST') return send(response, 200, engine.pause(id));
      if ((action === 'continue' && !child || action === 'retry' && child) && method === 'POST') {
        const data = await body(request), limit = data.limit;
        if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0)) throw new HttpError(400, '执行上限无效。');
        return send(response, 200, await engine.continue(id, child, limit as number | undefined,data.teamBudget));
      }
    }
    if (resource === 'plans' && !id && method === 'POST') {
      const data = await body(request), inputs = asObject(data.inputs);
      if (typeof data.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(data.id) || !cliIds.includes(data.cli as Cli) ||
        typeof data.task !== 'string' || !data.task.trim() || data.task.length > 24000) throw new HttpError(400, '编排请求无效。');
      fields(data.fields);
      const requested = data.fields as Field[];
      if (requested.length!==1||requested[0].name!=='reply'||requested[0].type!=='string')
        throw new HttpError(422,'旧接口只支持请求文本回复，请使用规划会话生成工作流。');
      if (!Number.isSafeInteger(data.round)) throw new HttpError(400,'编排轮次无效。');
      const plan = engine.plan({ id: data.id, cli: data.cli as Cli,
        body: { task: data.task, inputs: inputs as Data, fields: data.fields as Field[], round: Number(data.round), planning: true } });
      return send(response, 202, planResponse(plan));
    }
    if (resource === 'jobs' && id && !action && (method === 'GET' || method === 'DELETE')) {
      return send(response, 200, planResponse(engine.getPlan(id, method === 'DELETE')));
    }
    throw new HttpError(404, 'API 不存在。');
  }
  const server = createServer(async (request, response) => {
    secured(response);
    try {
      if (closing || !ready) throw new HttpError(503, '服务正在关闭。');
      const origin=checkHost(request,port);
      if(request.url==='/turn-tools'&&request.method==='POST'){
        if(request.headers.origin||request.headers['sec-fetch-site'])throw new HttpError(403,'浏览器不可调用回合工具。');
        return send(response,200,await engine.tools.request(request.headers.authorization,()=>body(request),request.socket.remotePort,port));
      }
      const target = request.url ?? '/';
      if (!target.startsWith('/') || target.startsWith('//')) throw new HttpError(400, '请求路径无效。');
      const pathname = new URL(target, 'http://127.0.0.1').pathname;
      if (pathname.startsWith('/api/') && !target.startsWith('/api/')) throw new HttpError(403, 'API 路径无效。');
      if(pathname==='/bootstrap'){
        if(request.method!=='POST')throw new HttpError(405,'方法不支持。');
        checkBrowser(request,origin);
        rejectAgentPeer(request);
        const {nonce:provided}=await body(request);
        if(!nonce||Date.now()>=expires||typeof provided!=='string'||!matchesToken(provided,nonce))
          throw new HttpError(401,loginRequired);
        nonce='';
        let session=sessions.get(origin);
        if(!session){
          session={cookie:randomBytes(32).toString('base64url'),key:randomBytes(32).toString('base64url')};
          sessions.set(origin,session);
        }
        response.setHeader('Set-Cookie',cookieName(port)+'='+session.cookie+'; HttpOnly; SameSite=Strict; Path=/');
        return send(response,200,{sessionKey:session.key});
      }
      if(pathname==='/api'||pathname.startsWith('/api/')){
        checkBrowser(request,origin);
        authorize(request,port,sessions.get(origin));
        rejectAgentPeer(request);
        return await api(request,response,pathname);
      }
      if (!['GET', 'HEAD'].includes(request.method ?? '')) throw new HttpError(405, '方法不支持。');
      let decoded: string;
      try { decoded = pathname === '/' ? '/index.html' : decodeURIComponent(pathname); }
      catch { throw new HttpError(400, '请求路径编码无效。'); }
      const asset = webAssets.get(decoded);
      if (!asset) throw new HttpError(404, '资源不存在。');
      response.setHeader('Content-Security-Policy', [
        "default-src 'self'",
        "script-src 'self'",
        "script-src-attr 'none'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        "object-src 'none'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
        "form-action 'self'",
        'connect-src ' + origin + ' ' + origin.replace(/^http:/, 'ws:'),
      ].join('; '));
      response.writeHead(200, { 'Content-Type': asset.contentType, 'Content-Length': asset.contents.length });
      response.end(request.method === 'HEAD' ? undefined : asset.contents);
    } catch (error) {
      if (response.headersSent) { response.destroy(); return; }
      if (error instanceof HttpError) send(response, error.status, { error: error.message,
        ...(error instanceof PlanningInputError?error.completion:{}) });
      else send(response, 500, { error: 'Knotu 无法完成此请求。' });
    }
  });

  server.on('upgrade', (request, socket, head) => {
    try {
      const path=request.url;
      if (closing || !ready || path!=='/api/events'&&path!=='/api/events?stream=1') throw new HttpError(404, 'WebSocket 不存在。');
      const origin=checkHost(request,port);
      checkBrowser(request,origin,true);
      authorize(request,port,sessions.get(origin),true);
      rejectAgentPeer(request);
      sockets.handleUpgrade(request, socket, head, connection => {
        connection.on('error', () => {});
        stream.attach(connection,path==='/api/events',()=>authorize(request,port,sessions.get(origin),true));
        sockets.emit('connection', connection, request);
      });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 400;
      socket.end('HTTP/1.1 ' + status + ' Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
  });

  try {
    await new Promise<void>((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolveListen(); });
    });
    port = (server.address() as { port: number }).port;
    engine.tools.origin='http://127.0.0.1:'+port;
    if(engine.runner instanceof ProcessExecutionRunner)await engine.runner.connect();
    await engine.recover();
    await cleanOrphanTurnTemps();
    if(database!==':memory:'&&store.claimWriter())remedies.recoveredWriter();
    expires=Date.now()+(options.bootstrapTtlMs??5*60_000);
    ready = true;
  } catch (error) {
    server.close();
    await engine.close(true);
    store.db.close();
    sockets.close();
    release();
    throw error;
  }
  const url='http://127.0.0.1:'+port+'/';
  return { port, store, engine, url, bootstrapUrl:url+'#bootstrap='+nonce,
    issueBootstrapUrl(){
      nonce=randomBytes(32).toString('base64url');
      expires=Date.now()+(options.bootstrapTtlMs??5*60_000);
      return url+'#bootstrap='+nonce;
    }, async close({ crash = false } = {}) {
    if (closing) return;
    closing = true;
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    const stopped = new Promise<void>(done => server.close(() => done()));
    try { await engine.close(crash); }
    finally {
      await stopped;
      await remedies.settle();
      try { if(!crash&&database!==':memory:')store.releaseWriter(); }
      finally { store.db.close(); release(); }
    }
  } };
}

function version(value: unknown): string | undefined {
  if (value === undefined) return;
  if (typeof value !== 'string') throw new HttpError(400, '工作流版本无效。');
  return value;
}
function planResponse(plan: { id: string; status: string; output?: Data; error?: string }) {
  return { id: plan.id, status: plan.status, output: plan.output, error: plan.error };
}
