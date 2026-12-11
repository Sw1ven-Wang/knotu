#!/usr/bin/env node
import { realpath } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { watchBootstrapTerminal } from './bootstrap-terminal.js';

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if(command==='mcp'||command==='tool'){
    const name=command==='tool'?args.shift():undefined;
    const {values}=parseArgs({args,options:{'credential-file':{type:'string'},json:{type:'string'}}});
    const path=values['credential-file']??process.env.KNOTU_TURN_FILE;
    if(!path)throw Error('缺少回合授权文件。');
    if(command==='mcp')return (await import('./mcp.js')).serveMcp(path);
    if(!name||!values.json)throw Error('请指定工具名称和 --json 参数。');
    const {toolClient}=await import('./turn-tool-client.js');
    const result=await toolClient(path)({action:'call',name,arguments:JSON.parse(values.json)});
    console.log(JSON.stringify(result));
    if(result.error)process.exitCode=1;
    return;
  }
  if(command==='gc'){
    const {values}=parseArgs({args,options:{workspace:{type:'string'},workflow:{type:'string'},preview:{type:'boolean'},'include-results':{type:'boolean',default:false},'worktree-retention-days':{type:'string'}}});
    if(!values.workspace)throw Error('请通过 --workspace 指定项目目录。');
    const workspace=await realpath(values.workspace);
    const {databasePath,lockWorkspace,Store}=await import('./store.js');
    const {collectHistory,deleteStoredRun,maintainStorage,previewStoredRuns}=await import('./git-history.js');
    const {Worktrees}=await import('./worktrees.js');
    const {Artifacts}=await import('./artifacts.js');
    const {lockProject}=await import('./project-lock.js');
    const db=databasePath(workspace);
    const unlockProject=lockProject(workspace);
    let unlock:()=>void;
    try{unlock=lockWorkspace(db);}catch(error){unlockProject();throw error;}
    try {
      const store=new Store(db);
      try{
        if(values.preview){console.log(JSON.stringify(previewStoredRuns(store,values.workflow),null,2));return;}
        const days=values['worktree-retention-days'];
        const {configured,persisted,effective}=store.retentionDays(days===undefined?undefined:Number(days));
        const retentionDays=Math.max(effective,persisted??effective);
        if(configured!==undefined&&persisted!==undefined&&configured!==persisted)
          console.warn('离线保留期与工作区设置不同，使用较长的 '+retentionDays+' 天。');
        const worktrees=new Worktrees(store,workspace,db+'.work',retentionDays,true);
        await worktrees.recover();
        if(values.workflow)store.workflow(values.workflow);
        const refs=values['include-results']?await collectHistory(store,workspace,values.workflow,true):{removed:[],skipped:[]};
        const result=await maintainStorage(store,worktrees,new Artifacts(store,worktrees).blobsRoot,id=>deleteStoredRun(store,workspace,id),values.workflow);
        console.log(JSON.stringify({...refs,...result},null,2));
      }
      finally{store.db.close();}
    }finally{try{unlock();}finally{unlockProject();}}
    return;
  }
  if (command !== 'start') throw Error('用法：knotu start --workspace <目录> [--port 4777] [--max-cli 2] [--runner-process] [--runner-env NAME]，或 knotu gc --workspace <目录> [--workflow ID] [--preview] [--include-results] [--worktree-retention-days 天数]');
  const { values } = parseArgs({ args, options: {
    workspace: { type: 'string' }, port: { type: 'string', default: '4777' }, 'max-cli': { type: 'string', default: '2' }, 'runner-process':{type:'boolean'},'runner-env':{type:'string',multiple:true},
    'turn-timeout':{type:'string',default:'1800'},'idle-timeout':{type:'string',default:'300'},
    'rate-retries':{type:'string',default:'2'},
    'quota-probes':{type:'string',default:'4'},
    'quota-delay-seconds':{type:'string',default:'60'},
    'worktree-retention-days':{type:'string'},
  } });
  const port = Number(values.port), maxCli = Number(values['max-cli']);
  if (!values.workspace) throw Error('请通过 --workspace 指定项目目录。');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('端口必须是 1 到 65535。');
  const {startServer}=await import('./server.js');
  const server = await startServer({ workspace: values.workspace, port, maxCli,runnerProcess:values['runner-process'],runnerEnv:values['runner-env'],turnTimeoutSeconds:Number(values['turn-timeout']),
    idleTimeoutSeconds:Number(values['idle-timeout']),rateRetries:Number(values['rate-retries']),
    quotaProbes:Number(values['quota-probes']),quotaDelayMs:Number(values['quota-delay-seconds'])*1000,
    worktreeRetentionDays:values['worktree-retention-days']===undefined?undefined:Number(values['worktree-retention-days']) });
  console.log('打开以下一次性引导链接（5 分钟内有效）：');
  console.log(server.bootstrapUrl);
  const stopReading=watchBootstrapTerminal(process.stdin,console.log,server.issueBootstrapUrl);
  let shuttingDown = false;
  const stop = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopReading();
    void server.close().catch(error => { console.error(error.message); process.exitCode = 1; });
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, stop);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
