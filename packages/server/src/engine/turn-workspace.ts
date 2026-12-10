import { consultationNode } from '../consultation.js';
import { schema } from '@weave/core';
import type { AgentNode, Data } from '@weave/core';
import { HttpError } from '../store.js';
import type { DispatchRow } from '../store.js';
import { head } from '../worktrees.js';
import type { EngineRuntime } from './runtime.js';

type WorkspaceServices = Pick<EngineRuntime,'store'|'sessions'|'artifacts'|'supervisors'|'worktrees'|'workspace'>;

export async function resolveTurnWorkspace(ctx:WorkspaceServices,options:{
  node?:AgentNode; dispatch?:DispatchRow; overrideCwd?:string; inputs:Data; consultation?:boolean; poolWorker?:boolean;
}){
  let {node}=options;
  const {dispatch,overrideCwd,inputs,consultation}=options;
  if(consultation&&node)node=consultationNode(node);
  if(node&&dispatch?.turn_kind==='delegate')node={...node,delivery:'single'};
  if(node&&dispatch?.turn_kind==='message')node={...node,permission:'read-only'};
  if(node?.team&&node.permission!=='read-only')throw new HttpError(422,'主管 Agent 必须使用只读权限。');
  const session = dispatch?.session_id ? ctx.sessions.get(dispatch.session_id) : undefined;
  const row=dispatch?ctx.store.run(dispatch.run_id):undefined;
  const inbound=row?ctx.artifacts.references(row.id,inputs).filter(ref=>ref.kind==='git-commit'):[];
  const knownCwd=session?.cwd;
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
  const cwd=isolated&&!overrideCwd&&!retained?await ctx.worktrees.cwd(await ctx.worktrees.use(row!,isolated,base,reviewing,node?.reviewTests?"audit":reviewing?"review":undefined),true):plannedCwd;
  if(isolated&&retained&&retained!==await ctx.worktrees.cwd(ctx.worktrees.pathFor(row!,isolated)))
    throw new HttpError(422,'旧会话的工作区不是成员独立 checkout。');
  const initialHead=isolated&&!overrideCwd?(memberRefs.length>1?memberRefs[0].sha:await head(cwd)):null;
  const memberConflicts=memberRefs.length>1?await ctx.artifacts.prepareMemberMerge(cwd,node!,memberRefs):[];
  if(knownCwd&&knownCwd!==cwd&&session)ctx.sessions.updateCliId(session.id,null);
  if(session)ctx.store.db.prepare('UPDATE agent_sessions SET cwd=? WHERE id=?').run(cwd,session.id);
  return {node,session,row,inbound,knownCwd,member,writableMember,reviewing,memberRefs,isolated,cwd,initialHead,memberConflicts};
}
