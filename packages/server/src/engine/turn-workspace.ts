import { consultationNode } from '../consultation.js';
import { schema } from '@weave/core';
import type { AgentNode, Data } from '@weave/core';
import { HttpError } from '../store.js';
import type { DispatchRow } from '../store.js';
import { head } from '../worktrees.js';
import type { EngineRuntime } from './runtime.js';

type WorkspaceServices = Pick<EngineRuntime,'store'|'sessions'|'artifacts'|'supervisors'|'worktrees'|'workspace'>;

export async function resolveTurnWorkspace(ctx:WorkspaceServices,options:{
  node?:AgentNode; dispatch?:DispatchRow; overrideCwd?:string; inputs:Data; round:number; consultingParent?:string; poolWorker?:boolean;
}){
  let {node}=options;
  const {dispatch,overrideCwd,inputs,consultingParent}=options;
  const consultation=Boolean(consultingParent);
  if(consultation&&node)node=consultationNode(node);
  if(node&&dispatch?.turn_kind==='delegate')node={...node,delivery:'single'};
  if(node&&dispatch?.turn_kind==='message')node={...node,permission:'read-only'};
  if(node?.team&&node.permission!=='read-only')throw new HttpError(422,'主管 Agent 必须使用只读权限。');
  const session = dispatch?.session_id ? ctx.sessions.get(dispatch.session_id) : undefined;
  const knownCwd=session?.cwd;
  const row=dispatch?ctx.store.run(dispatch.run_id):undefined;
  const inbound=row?ctx.artifacts.references(row.id,inputs).filter(ref=>ref.kind==='git-commit'):[];
  let consultationCheckout:string|undefined;
  if(consultingParent&&row&&dispatch&&node){
    const parent=ctx.store.dispatch(consultingParent);
    if(!parent||parent.run_id!==row.id||parent.process_clean!==1||parent.cleanup_error)
      throw new HttpError(409,'咨询需等待提问回合完成清理。');
    const parentCwd=parent.session_id?ctx.sessions.get(parent.session_id).cwd:undefined;
    consultationCheckout=parentCwd?await ctx.worktrees.registeredCheckout(row.id,parentCwd):undefined;
    if(!consultationCheckout&&inbound.length)
      consultationCheckout=await ctx.worktrees.use(row,{id:dispatch.id,name:node.name,sessionPolicy:'fresh'},inbound[0].sha,true,'review');
    if(consultationCheckout){
      const cwd=await ctx.worktrees.cwd(consultationCheckout);
      ctx.store.db.prepare('UPDATE agent_sessions SET cwd=? WHERE id=?').run(cwd,session!.id);
      return {node,session,row,inbound,knownCwd,cwd,consultationCheckout,initialHead:null,memberConflicts:[],
        member:false,writableMember:false,reviewing:false,memberRefs:[],isolated:undefined};
    }
  }
  const member=!consultation&&!options.poolWorker&&dispatch&&ctx.supervisors.member(dispatch.run_id,dispatch.node_key);
  const writableMember=Boolean(member&&node?.permission==='workspace-write');
  if(writableMember&&node?.workspace!=='worktree')throw new HttpError(422,'可写成员必须使用独立 worktree，禁止共享写入。');
  const reviewing=Boolean(!member&&node?.permission==='read-only'&&inbound.length&&schema(node).some(field=>field.type==='boolean'&&field.name==='approved'));
  if(node?.reviewTests&&(dispatch?.turn_kind!=='workflow'||!reviewing||new Set(inbound.map(ref=>ref.sha)).size!==1))
    throw new HttpError(422,'可运行测试的审核需要本次运行的唯一 Git 候选产物。');
  if(reviewing)node={...node!,workspace:'worktree'};
  if(row&&!member&&node?.workspace==='worktree'&&new Set(inbound.map(ref=>ref.sha)).size>1)
    throw Error('隔离工作区只能接收一个 Git 产物作为起点，请先汇合。');
  const memberBase=inputs.base_artifact??inputs.base;
  const memberRefs=row&&writableMember&&memberBase!==undefined?ctx.artifacts.gitReferences(row.id,memberBase):[];
  const retained=dispatch?.turn_kind==='takeover'||dispatch?.turn_kind==='message'?knownCwd:undefined;
  if(retained&&row&&node&&node.workspace!=='worktree'){
    const registered=ctx.worktrees.pathFor(row,node);
    if(ctx.store.db.prepare('SELECT 1 FROM worktrees WHERE path=? AND run_id=?').get(registered,row.id)&&
      retained===await ctx.worktrees.cwd(registered))node={...node,workspace:'worktree'};
  }
  const isolated=row&&node?.workspace==='worktree'?node:undefined;
  const plannedCwd=overrideCwd??retained??(isolated?await ctx.worktrees.cwd(ctx.worktrees.pathFor(row!,isolated)):ctx.workspace);
  if(session&&node?.workspace==='worktree'&&ctx.store.db.prepare(
    "SELECT 1 FROM dispatches d JOIN agent_sessions s ON s.id=d.session_id WHERE s.cwd=? AND d.id!=? AND (d.status IN ('running','waiting') OR d.process_clean=0) LIMIT 1"
  ).get(plannedCwd,dispatch!.id))throw Error('隔离工作区正在被其他派发使用。');
  const base=member?memberRefs[0]?.sha:inbound[0]?.sha;
  const persistedHead=dispatch&&ctx.store.dispatch(dispatch.id)?.initial_head;
  const savedHead=persistedHead??(dispatch?.turn_kind==='workflow'&&session?.cli_session_id?
    ctx.store.db.prepare(`SELECT initial_head FROM dispatches WHERE run_id=? AND token_id=? AND node_key=?
      AND session_id=? AND id<>? AND initial_head IS NOT NULL ORDER BY attempt DESC LIMIT 1`)
      .get(dispatch.run_id,dispatch.token_id,dispatch.node_key,session.id,dispatch.id)?.initial_head as string|undefined:undefined);
  const writable=Boolean(isolated&&!reviewing&&!overrideCwd&&!retained&&node?.permission!=='read-only');
  const reuse=Boolean(writable&&savedHead);
  const cwd=isolated&&!overrideCwd&&!retained?(reuse?await ctx.worktrees.reuse(row!,isolated):
    await ctx.worktrees.cwd(await ctx.worktrees.use(row!,isolated,base,reviewing,node?.reviewTests?"audit":reviewing?"review":undefined),true)):plannedCwd;
  if(isolated&&retained&&retained!==await ctx.worktrees.cwd(ctx.worktrees.pathFor(row!,isolated)))
    throw new HttpError(422,'旧会话的工作区不是成员独立 checkout。');
  const initialHead=isolated&&!overrideCwd?(reuse?savedHead!:
    (memberRefs.length>1||writable&&options.round>1?base??row!.base_sha??await head(cwd):await head(cwd))):null;
  const memberConflicts=memberRefs.length>1&&!reuse?await ctx.artifacts.prepareMemberMerge(cwd,node!,memberRefs):[];
  if(writable&&dispatch&&initialHead&&!persistedHead)
    ctx.store.db.prepare('UPDATE dispatches SET initial_head=? WHERE id=?').run(initialHead,dispatch.id);
  if(knownCwd&&knownCwd!==cwd&&session?.cli_session_id)
    throw new HttpError(409,'原会话绑定的工作区已变更。请恢复原目录后选择以受限模式续接或信任当前配置。');
  if(session)ctx.store.db.prepare('UPDATE agent_sessions SET cwd=? WHERE id=?').run(cwd,session.id);
  return {node,session,row,inbound,knownCwd,member,writableMember,reviewing,memberRefs,isolated,cwd,consultationCheckout,initialHead,memberConflicts};
}
