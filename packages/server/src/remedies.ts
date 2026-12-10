import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Cli } from '@weave/core';
import { localDependencies, redactSecrets } from './cli-environment.js';
import type { Engine } from './engine.js';
import type { Check, CheckEvent, Environment } from './environment.js';
import { canInstallSocat, dependencyCommand, fixMode, installCli, installSocat, MissingSocatLibrary, modeMismatch, npmCommand, packages, pinnedPackage } from './remedy-host.js';
import type { ModeItem } from './remedy-host.js';
import { claudeSandbox, cliIds, resolveCommand } from './runner.js';
import { HttpError } from './store.js';
import { git } from './worktrees.js';

type Remedy = {id:string;title:string;effect:string;nonce?:string;cost?:string;command?:string;alternatives?:{label:string;command:string}[]}
  & ({tier:'confirm';undo:string}|{tier:'manual'|'auto';undo?:string});
type Scope = {id:string;versionId:string};
type Result = {id:string;title:string;status:'done'|'failed'|'skipped';summary:string;output?:string;next?:Remedy};
type Task = {check:Check;remedy:Remedy;target?:string;manualCommand?:string;scope?:Scope;recheck?:string[];run:()=>string|Promise<string>};
type Permit = {until:number;task:Task};
type Issue = Check & {nodeId?:string;remedy?:Remedy;remedies?:Remedy[];autoRepair?:{remedy:Remedy;outcome:Result}};
type Scan = {checkedAt:string;checks:Issue[]};
class NoRepairNeeded extends Error {}
const nonceLifetime=5*60*1000, retryAfter=24*60*60*1000;
const confirm=(id:string,title:string,effect:string,undo:string,cost?:string):Remedy=>({id,tier:'confirm',title,effect,undo,cost});
const manual=(title:string,effect:string,command?:string):Remedy=>({id:'manual-guide',tier:'manual',title,effect,command});
const auto=(id:string,title:string,effect:string):Remedy=>({id,tier:'auto',title,effect});
const cliCheck=(cli:Cli)=>[cli+'.install',cli+'.version',cli+'.login',cli+'.tools',cli+'.resume'];
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export class Remedies {
  private readonly nonces=new Map<string,Permit>();
  private readonly running=new Map<string,Promise<Result>>();
  private readonly startupRepairs:Result[]=[];
  private lastAuto?:{scan:Scan;force:boolean;process:Promise<{snapshot:Scan;repairs:Result[]}>};
  constructor(private environment:Environment,private engine:Engine,private database:string,private managedDirectory?:string,
    private now=()=>Date.now()) {}

  private get store(){return this.engine.store;}
  history(){return this.store.db.prepare('SELECT at,action,tier,result,summary,trigger,target,occurrences FROM remedy_audit ORDER BY at DESC,row_id DESC LIMIT 100').all();}
  async settle(){await Promise.allSettled(this.running.values());}

  recoveredWriter(){
    const id='release-orphan-writer-lock',summary='SQLite 已释放上次异常退出留下的工作区写入锁。';
    this.audit(id,'auto','done',summary,'auto',resolve(this.database)+'.owner');
    this.startupRepairs.push({id,title:'恢复工作区写入锁',status:'done',summary});
  }

  private modes():ModeItem[]{
    const providers=this.engine.providers.directory, turns=this.engine.turnFiles.root;
    const modes:ModeItem[]=[{path:providers,mode:0o700,directory:true},{path:turns,mode:0o700,directory:true}];
    if(this.managedDirectory)modes.push({path:this.managedDirectory,mode:0o700,directory:true});
    if(this.database!==':memory:')for(const ext of ['','.token','.owner','-wal','-shm'])
      modes.push({path:resolve(this.database+ext),mode:0o600});
    try{
      if(lstatSync(providers).isDirectory()){
        for(const row of this.store.db.prepare('SELECT DISTINCT secret_ref FROM provider_profiles WHERE secret_ref IS NOT NULL').all()){
          if(uuid.test(String(row.secret_ref)))modes.push({path:join(providers,String(row.secret_ref)),mode:0o600});
        }
      }
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    return modes.filter(modeMismatch);
  }

  private expiredTurns(){
    if(this.engine.referencedProcesses())return [];
    const protectedPaths=new Set(this.store.db.prepare(
      "SELECT turn_directory FROM dispatches WHERE turn_directory IS NOT NULL AND (status IN ('running','waiting') OR process_clean=0 OR cleanup_error IS NOT NULL)"
    ).all().map(row=>String(row.turn_directory)));
    return this.engine.turnFiles.expired(protectedPaths,this.now()-60*60*1000);
  }

  private maintenance():Task[]{
    const tasks:Task[]=[];
    const add=(condition:()=>number,id:string,title:string,effect:string,target:string,run:()=>string)=>{
      let count:number;
      try{count=condition();}catch{count=1;}
      if(count)tasks.push({check:{id:'host.'+id,label:title,status:'warn',summary:effect,durationMs:0},target,remedy:auto(id,title,effect),run});
    };
    add(()=>this.expiredTurns().length,'clear-expired-turns','清理过期回合文件','清除闲置超过一小时的 Weave 回合目录及其中临时密钥和授权文件。',this.engine.turnFiles.root,()=>{
      const paths=this.expiredTurns();
      for(const path of paths)this.engine.turnFiles.remove(path);
      return '已清理 '+paths.length+' 个过期回合目录。';
    });
    add(()=>this.engine.staleSessions(),'reset-busy-sessions','恢复空闲会话','恢复没有在途派发的忙碌会话。',this.engine.workspace,()=> '已恢复 '+this.engine.resetIdleSessions()+' 个会话。');
    add(()=>this.environment.stuckProbes().length,'release-probe-slots','释放超时检测槽位','终止超过期限仍未退出的免费检测命令。',this.engine.workspace,()=> '已重置 '+this.environment.stopStuckProbes()+' 个免费检测槽位。');
    for(const [index,path] of this.engine.worktrees.pendingCleanup().entries()){
      const title='回收已结束的隔离工作区';
      const effect='仅回收已登记、干净且没有在途派发的隔离工作区。';
      tasks.push({check:{id:'host.collect-worktrees.'+index,label:title,status:'warn',summary:effect,detail:path,durationMs:0},
        target:path,remedy:auto('collect-worktrees',title,effect),manualCommand:'git worktree list',
        run:()=>{this.engine.worktrees.cleanupOne(path);return '已回收隔离工作区。';}});
    }
    add(()=>this.modes().length,'fix-state-permissions','修正 Weave 状态权限','将 Weave 所有的状态目录设为 0700，状态文件和密钥设为 0600。',resolve(this.database),()=>{
      const changed=this.modes().filter(fixMode);
      if(this.modes().length)throw new HttpError(409,'有状态目录或文件无法安全修复，请在终端核对文件归属和链接。');
      return '已修正 '+changed.length+' 个状态路径：'+changed.map(item=>item.path).slice(0,8).join('、')+(changed.length>8?' 等。':'。');
    });
    return tasks;
  }

  private processTasks(workflow?:string):Task[]{
    return this.store.db.prepare("SELECT d.id,d.node_key,d.cleanup_error,r.workflow_id FROM dispatches d JOIN runs r ON r.id=d.run_id "+
      "WHERE d.cleanup_error IS NOT NULL AND d.status<>'running' AND (? IS NULL OR r.workflow_id=?)")
      .all(workflow??null,workflow??null)
      .map(row=>({check:{id:'host.cleanup.'+row.id,label:'节点 '+row.node_key+' · 残留进程',status:'fail',summary:String(row.cleanup_error),durationMs:0},
        target:'派发 '+row.id+' · 节点 '+row.node_key+' · 工作流 '+row.workflow_id,
        remedy:confirm('confirm-process-exit','确认残留进程已结束','请先在系统终端或任务管理器确认该派发的全部残留进程已结束。确认会解除该派发的重试限制。','此确认无法撤销。确认后仍需手动重试。'),
        run:()=>{this.engine.confirmCleanup(String(row.id));return '已解除重试限制。';}}));
  }

  private makeTask(check:Issue,remedy:Remedy,run:Task['run'],recheck?:string[],scope?:Scope,target?:string):Task {
    return {check,remedy,run,recheck,scope,target};
  }

  private checkCli(check:Issue){
    const id=check.nodeId&&check.id.startsWith(check.nodeId+'.')?check.id.slice(check.nodeId.length+1):check.id;
    return cliIds.find(cli=>id.startsWith(cli+'.'));
  }

  private async checkTasks(check:Issue,scope?:Scope):Promise<Task[]>{
    const make=(remedy:Remedy,run:Task['run'],recheck?:string[],target?:string)=>this.makeTask(check,remedy,run,recheck,scope,target);
    const cli=this.checkCli(check);
    const checkId=check.nodeId&&check.id.startsWith(check.nodeId+'.')?check.id.slice(check.nodeId.length+1):check.id;
    const tasks:Task[]=[];
    const explain=(remedy:Remedy)=>tasks.push(make(remedy,()=>{throw new HttpError(400,'请手动处理此项。');}));
    if(cli&&checkId===cli+'.disabled'){
      tasks.push(make(confirm('enable-cli','启用 '+cli,'只更改当前项目的 CLI 设置，保留工作流和历史。','可在环境检测中再次停用。'),()=>{
        this.engine.clis.set(cli,true);
        this.environment.invalidate();
        return '已启用 '+cli+'。';
      },undefined,cli));
      explain(manual('更换执行工具','在画布中编辑此节点，选择其他已启用的 CLI 并保存。'));
    }else if(cli&&checkId===cli+'.install'&&check.status==='fail'){
      if(cli!=='antigravity'&&await npmCommand()){
        const pkg=pinnedPackage(cli);
        tasks.push(make(confirm('install-cli','安装已验证的 '+cli+' 版本',
          'npm 将 '+pkg+' 安装到 ~/.local。若期间出现 PATH 优先级更高的安装，Weave 会使用该路径，并在重测中显示。',
          '在终端运行 npm uninstall -g --prefix ~/.local '+packages[cli]+'。'),async()=>{
          if(resolveCommand(cli,this.engine.workspace))
            throw new NoRepairNeeded('已找到 CLI，无需安装。');
          await installCli(cli);
          if(!resolveCommand(cli,this.engine.workspace))throw new HttpError(422,'npm 已运行，但仍未找到 CLI。请在终端检查 ~/.local 中的安装。');
          return '已安装 '+pkg+'，请检查登录和版本。';
        },cliCheck(cli),pkg));
      }
      explain(manual('打开 CLI 安装说明','按卡片上的安装说明操作，安装后再检测。'));
    }else if(cli&&checkId===cli+'.login'&&(check.status==='fail'||cli==='antigravity'&&check.status==='skip')){
      explain(manual('在终端登录','在 Orca 或本机终端运行命令，按提示完成登录后重新检测。',check.fix?.command??(cli==='antigravity'?'agy':undefined)));
    }else if(checkId==='claude.permission.workspace-write'&&check.status==='fail'){
      const missing=claudeSandbox().missing;
      if(missing.includes('socat')&&canInstallSocat())tasks.push(make(confirm('install-socat','在用户目录安装 socat','下载发行版软件包并解包到 ~/.local/opt/weave-deps。此目录只加入 Weave 启动的 Claude 的 PATH。','删除 ~/.local/opt/weave-deps/bin/socat，即恢复使用系统依赖。'),async()=>{
        if(!claudeSandbox().missing.includes('socat'))throw new HttpError(409,'socat 已可用，请重新检测。');
        await installSocat();return '已安装用户目录中的 socat。';
      },['claude.permission.workspace-write'],join(localDependencies(),'socat')));
      const command=dependencyCommand(missing);
      const alternatives=(['apt','dnf','pacman'] as const).flatMap(manager=>{
        const option=dependencyCommand(missing,manager);
        const labels={apt:'Debian / Ubuntu',dnf:'Fedora',pacman:'Arch'};
        return option&&option!==command?[{label:labels[manager],command:option}]:[];
      });
      explain({...manual('安装系统依赖','在 Orca 或本机终端执行对应发行版的命令。',command),alternatives});
      if(scope&&check.nodeId)tasks.push(this.editTask(check,scope,'use-no-shell','改用无终端沙箱权限',
        '生成工作流新版本。Claude 的终端命令将失去沙箱限制，可访问当前用户可访问的位置。','permission','workspace-write-no-shell'));
    }else if(checkId==='worktree'&&scope&&check.nodeId){
      tasks.push(this.editTask(check,scope,'use-shared-workspace','改用共享项目目录',
        '生成工作流新版本。此节点的工作文件会直接写入共享项目目录。','workspace','shared'));
      explain(manual('创建首个提交','在仓库中审核要纳入版本控制的文件并提交一次，然后重新检测。'));
    }else if(check.id==='host.head'&&check.condition==='head-missing'){
      try{
        if(git(this.engine.workspace,['rev-parse','--is-inside-work-tree']).trim()==='true'){
          tasks.push(make(confirm('create-initial-commit','创建空的初始提交','在当前 Git 分支添加一个空提交，使用当前 Git 用户身份，保留已暂存文件。','可用 Git 手动移除该提交。若已经共享，请与协作者协调。'),()=>{
            try{git(this.engine.workspace,['rev-parse','--verify','HEAD']);}
            catch{
              git(this.engine.workspace,['commit','--allow-empty','--only','-m','Initialize project']);
              return '已创建初始提交。';
            }
            throw new HttpError(409,'当前分支已有提交，请重新检测。');
          },['host.head','host.clean'],this.engine.workspace));
        }
      }catch{ /* A project without Git does not get a commit action. */ }
    }
    if(!tasks.length&&check.fix&&check.status!=='ok')explain(manual('手动处理',check.fix.text,check.fix.command));
    return tasks;
  }

  private editTask(check:Issue,scope:Scope,id:string,title:string,effect:string,key:'workspace'|'permission',value:string):Task{
    return this.makeTask(check,confirm(id,title,effect,'在节点设置中改回原选项并保存，将再次生成一个版本。'),()=>{
      const graph=this.store.version(scope.versionId);
      const node=graph.nodes.find(node=>node.id===check.nodeId);
      if(node?.type!=='agent')throw new HttpError(409,'原节点已不可用。');
      if(key==='permission'){
        if(node.cli!=='claude'||(node.permission??'workspace-write')!=='workspace-write'||claudeSandbox().available)
          throw new HttpError(409,'当前节点已不需要变更权限。');
        node.permission='workspace-write-no-shell';
      }else node.workspace='shared';
      const saved=this.store.saveWorkflow(graph,scope.id,false,scope.versionId);
      return '已生成新的工作流版本 '+saved.versionId+'。';
    },undefined,scope,'工作流 '+scope.id+' · 节点 '+check.nodeId);
  }

  private deepTasks(scan:Scan):Task[]{
    return this.engine.clis.enabled.filter(cli=>scan.checks.some(check=>check.id===cli+'.install'&&check.status==='ok')).map(cli=>
      this.makeTask({id:cli+'.deep',label:'深度检测',status:'skip',summary:'验证 CLI 在本机的实际执行能力。',durationMs:0},
        confirm('deep-check','运行 '+cli+' 深度检测','启动一次隔离的本机 CLI 回合并校验模型响应与提交能力。','已消耗的额度无法撤回。','消耗 1 次模型调用'),
        ()=>{
          this.engine.startDeep(cli,result=>{
            this.audit('deep-check','confirm',result.status==='done'?'done':'failed',
              result.status==='done'?'深度检测已通过。':'深度检测未通过，请查看阶段结果。','confirmed',cli);
          });
          return '深度检测已启动，可在卡片上查看阶段进度。';
        },undefined,undefined,cli));
  }

  private remember(task:Task):Remedy {
    const {remedy}=task;
    if(remedy.tier!=='confirm')return remedy;
    const now=this.now();
    for(const [nonce,permit] of this.nonces)if(permit.until<=now)this.nonces.delete(nonce);
    if(this.nonces.size>=2048)this.nonces.delete(this.nonces.keys().next().value!);
    const nonce=randomUUID();
    this.nonces.set(nonce,{until:now+nonceLifetime,task});
    return {...remedy,nonce};
  }

  private async decorate(check:Issue,scope?:Scope,extra:Task[]=[]){
    const tasks=[...await this.checkTasks(check,scope),...extra];
    if(!tasks.length)return !check.remedy&&check.autoRepair?{...check,remedy:check.autoRepair.remedy}:check;
    const remedies=tasks.map(task=>this.remember(task));
    return {...check,remedy:remedies[0],remedies};
  }

  private async errorDetails(error:unknown){
    if(error instanceof MissingSocatLibrary)return {summary:error.message,
      next:manual('安装缺失的共享库','请在 Orca 或本机终端运行命令，完成后重新检测。',error.command)};
    if(error instanceof HttpError)return {summary:error.message};
    const err=error as {code?:number|string;stderr?:string;stdout?:string};
    const secrets=Object.entries(process.env).flatMap(([key,value])=>value&&/SECRET|TOKEN|KEY|PASSWORD|AUTH|PROXY/i.test(key)?[value]:[]);
    for(const profile of this.engine.providers.list()){
      try{const secret=this.engine.providers.load(profile.id,profile.kind==='anthropic'?'claude':'codex').secret;
        if(secret)secrets.push(secret);
      }catch{ /* Profile has no accessible secret. */ }
    }
    const output=redactSecrets([err.stderr,err.stdout].filter(Boolean).join('\n'),secrets)
      .replace(/https?:\/\/[^\s/@]+@/gi,'https://[已隐藏]@')
      .replace(/^.*(?:authorization|bearer|token|password|api[_ -]?key|secret).*$/gim,'[已隐藏凭据行]').slice(-4000);
    return {summary:'修复执行失败'+(typeof err.code==='number'?'（退出码 '+err.code+'）':'')+'。',output:output||undefined};
  }

  private taskTarget(task:Task){return task.target??task.check.id;}
  private runningKey(task:Task){
    return task.remedy.tier==='auto'?JSON.stringify([task.remedy.id,this.taskTarget(task)]):task.remedy.id;
  }
  private recentFailure(task:Task){
    const row=this.store.db.prepare('SELECT summary FROM remedy_backoff WHERE action=? AND target=? AND failed_at>?')
      .get(task.remedy.id,this.taskTarget(task),this.now()-retryAfter);
    return row?String(row.summary):undefined;
  }
  private manualFailure(task:Task,summary:string){
    return manual('自动修复未成功，需要手动处理',summary+
      (task.check.detail?' 路径：'+task.check.detail:'')+'。请检查后重新检测。',task.manualCommand);
  }
  private audit(id:string,tier:Remedy['tier'],status:Result['status'],summary:string,trigger:'auto'|'confirmed',target=''){
    const at=this.store.timestamp();
    this.store.transaction(()=>{
      const previous=this.store.db.prepare(
        'SELECT row_id,result,summary FROM remedy_audit WHERE action=? AND target=? AND trigger=? ORDER BY at DESC,row_id DESC LIMIT 1'
      ).get(id,target,trigger);
      if(previous?.result===status&&previous.summary===summary)
        this.store.db.prepare('UPDATE remedy_audit SET occurrences=occurrences+1,at=? WHERE row_id=?').run(at,previous.row_id);
      else this.store.db.prepare('INSERT INTO remedy_audit(at,action,tier,result,summary,trigger,target) VALUES(?,?,?,?,?,?,?)')
        .run(at,id,tier,status,summary,trigger,target);
      this.store.db.prepare('DELETE FROM remedy_audit WHERE row_id IN (SELECT row_id FROM remedy_audit ORDER BY at DESC,row_id DESC LIMIT -1 OFFSET 1000)').run();
      this.store.db.prepare('DELETE FROM remedy_backoff WHERE failed_at<=?').run(this.now()-retryAfter);
      if(trigger==='auto'){
        if(status==='failed')this.store.db.prepare('INSERT INTO remedy_backoff VALUES(?,?,?,?) '+
          'ON CONFLICT(action,target) DO UPDATE SET failed_at=excluded.failed_at,summary=excluded.summary')
          .run(id,target,this.now(),summary);
        else this.store.db.prepare('DELETE FROM remedy_backoff WHERE action=? AND target=?').run(id,target);
      }
    });
  }

  private execute(task:Task,trigger:'auto'|'confirmed'):Promise<Result>{
    const {remedy}=task,key=this.runningKey(task);
    const result=(status:Result['status'],summary:string,output?:string,manualNext?:Remedy):Result=>{
      this.audit(remedy.id,remedy.tier,status,summary,trigger,this.taskTarget(task));
      const next=status==='failed'?(manualNext??(trigger==='auto'?this.manualFailure(task,summary):
        manual('下一步','按检测项的终端说明手动处理，完成后重新检测。'))):undefined;
      return {id:remedy.id,title:remedy.title,status,summary,output,next};
    };
    const promise=Promise.resolve().then(task.run).then(summary=>result('done',summary),async error=>{
      if(error instanceof NoRepairNeeded)return result('skipped',error.message);
      const {summary,output,next}=await this.errorDetails(error);return result('failed',summary,output,next);
    }).finally(()=>this.running.delete(key));
    this.running.set(key,promise);
    return promise;
  }

  async apply(data:Record<string,unknown>){
    const {id,nonce,checkId}=data;
    if(Object.keys(data).length!==3||typeof id!=='string'||typeof nonce!=='string'||typeof checkId!=='string')
      throw new HttpError(400,'修复请求只能包含动作、检测项和确认凭据。');
    const permit=this.nonces.get(nonce);
    if(!permit||permit.until<=this.now())throw new HttpError(409,'确认已使用或过期，请重新检测。');
    const task=permit.task;
    if(task.remedy.id!==id||task.check.id!==checkId)throw new HttpError(400,'修复动作不匹配，请重新检测。');
    this.nonces.delete(nonce);
    if(task.scope&&this.store.workflow(task.scope.id).version_id!==task.scope.versionId)
      throw new HttpError(409,'工作流已更新，请重新检查。');
    const cli=this.checkCli(task.check);
    if(cli&&id!=='enable-cli')this.engine.clis.assertEnabled(cli);
    if(this.running.has(id))throw new HttpError(409,'此修复正在执行。');
    const outcome=await this.execute(task,'confirmed');
    const original=await this.environment.scan();
    let after:Check|undefined, versionId:string|undefined;
    if(task.recheck?.length){
      const checks=await this.environment.recheck(new Set(task.recheck),original.checks);
      const source=task.scope&&'nodeId' in task.check?checkId.slice(String(task.check.nodeId).length+1):checkId;
      after=checks.find(check=>check.id===source);
      if(id==='install-cli'&&after?.detail&&after.status==='ok')
        after={...after,summary:'Weave 实际使用：'+after.detail.split('\n').join(' ')};
    }
    if(task.scope){
      const updated=await this.preflight(task.scope.id);
      versionId=updated.versionId;
      if(!after)after=updated.issues.find(issue=>issue.id===checkId);
      if(!after&&outcome.status==='done'&&['use-shared-workspace','use-no-shell'].includes(id))
        after={...task.check,status:'ok',summary:id==='use-shared-workspace'?'节点已使用共享项目目录。':'节点已使用工作区可写（无终端沙箱）。'};
    }
    if(!after&&id==='confirm-process-exit'&&outcome.status==='done')
      after={...task.check,status:'ok',summary:'已确认残留进程结束。'};
    return {outcome,before:task.check,after,versionId,deep:this.engine.deepResults()};
  }

  private async autoScan(force:boolean,listen?:(event:CheckEvent)=>void){
    const snapshot=await this.environment.scan(force,listen);
    if(this.lastAuto?.scan.checks===snapshot.checks&&(!force||this.lastAuto.force))return this.lastAuto.process;
    const process:Promise<{snapshot:Scan;repairs:Result[]}>=Promise.resolve().then(async()=>{
      const repairs=this.startupRepairs.splice(0), checks:Issue[]=[...snapshot.checks], retest=new Set<string>();
      const startup=[...repairs];
      const absent=this.engine.clis.enabled.filter(cli=>checks.some(check=>check.id===cli+'.install'&&check.status==='fail'));
      const tasks=this.maintenance();
      if(absent.length){
        const recheck=absent.flatMap(cliCheck);
        tasks.push(this.makeTask(checks.find(check=>check.id===absent[0]+'.install')!,
          auto('refresh-cli-paths','重新解析 CLI 路径','重新读取命令安装位置和登录状态。'),
          ()=>{for(const id of recheck)retest.add(id);return '已重新解析 '+absent.length+' 个 CLI 的路径。';},recheck,undefined,absent.join('、')));
      }
      const maintenanceChecks:Issue[]=[];
      for(const task of tasks){
        const failure=force?undefined:this.recentFailure(task);
        if(failure){
          const failureRemedy=this.manualFailure(task,failure);
          const remedy={...failureRemedy,title:'手动检查'};
          maintenanceChecks.push({...task.check,summary:failureRemedy.title,remedy,remedies:[remedy]});
          continue;
        }
        const outcome=await (this.running.get(this.runningKey(task))??this.execute(task,'auto'));
        repairs.push(outcome);
        if(task.recheck)continue;
        maintenanceChecks.push({...task.check,status:outcome.status==='done'?'ok':'warn',
          summary:outcome.summary,autoRepair:{remedy:task.remedy,outcome},
          ...(outcome.next?{remedy:outcome.next,remedies:[outcome.next]}:{})});
      }
      if(retest.size){
        const fresh=await this.environment.recheck(retest,checks);
        checks.splice(0,checks.length,...fresh);
        if(this.lastAuto?.process===process)this.lastAuto.scan={...snapshot,checks:fresh};
      }
      checks.push(...maintenanceChecks);
      for(const outcome of startup)checks.push({id:'host.'+outcome.id,label:outcome.title,status:'ok',
        summary:outcome.summary,durationMs:0,autoRepair:{remedy:auto(outcome.id,outcome.title,outcome.summary),outcome}});
      const paths=repairs.find(result=>result.id==='refresh-cli-paths');
      if(paths&&absent.every(cli=>checks.some(check=>check.id===cli+'.install'&&check.status==='fail')))
        repairs.splice(repairs.indexOf(paths),1);
      return {snapshot:{checkedAt:snapshot.checkedAt,checks},repairs};
    });
    this.lastAuto={scan:snapshot,force,process};
    return process;
  }

  async scan(force=false,listen?:(event:CheckEvent)=>void){
    const {snapshot,repairs}=await this.autoScan(force,listen);
    const enabled=new Set(this.engine.clis.enabled);
    const checks=await Promise.all(snapshot.checks.filter(check=>{const cli=this.checkCli(check);return !cli||enabled.has(cli);})
      .map(check=>this.decorate(check)));
    for(const task of [...this.deepTasks(snapshot),...this.processTasks()])checks.push(await this.decorate(task.check,undefined,[task]));
    return {checks,checkedAt:snapshot.checkedAt,repairs,deep:this.engine.deepResults(),enabledClis:this.engine.clis.enabled};
  }

  async preflight(workflowId:string,force=false){
    const {snapshot,repairs}=await this.autoScan(force);
    const workflow=this.store.workflow(workflowId);
    const scope={id:workflow.id,versionId:workflow.version_id};
    const result=await this.environment.preflight(this.store.version(scope.versionId),snapshot);
    const issues=await Promise.all(result.issues.map(issue=>this.decorate(issue,scope)));
    if(result.issues.some(issue=>issue.id.endsWith('.worktree'))){
      const host=snapshot.checks.find(check=>check.id==='host.head');
      if(host){
        const decorated=await this.decorate(host,scope);
        if(decorated.remedy?.tier==='confirm')issues.push(decorated);
      }
    }
    for(const check of snapshot.checks.filter(check=>check.remedy?.tier==='manual'))issues.push(check);
    for(const task of this.processTasks(workflowId))issues.push(await this.decorate(task.check,undefined,[task]));
    return {...result,issues,blocked:issues.some(issue=>issue.status==='fail'),repairs,versionId:scope.versionId,workflowId};
  }
}
