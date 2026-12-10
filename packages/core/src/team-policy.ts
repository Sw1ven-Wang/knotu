import { isCli } from './cli-catalog.js';
const within = (value:unknown, min:number, max:number) =>
  typeof value==='number' && Number.isSafeInteger(value) && value>=min && value<=max;
const record = (value:unknown):value is Record<string,unknown> => !!value&&typeof value==='object'&&!Array.isArray(value);

export function teamPolicyIssue(value:unknown): string {
  if (!record(value) || !Object.keys(value).every(key=>['allowedClis','maxConcurrent','maxAgents','permissionCeiling','defaultWorkspace','budget'].includes(key)))
    return '主管团队策略格式无效。';
  const { allowedClis, maxConcurrent, maxAgents, permissionCeiling, defaultWorkspace, budget } = value;
  if (!Array.isArray(allowedClis) || !allowedClis.length || new Set(allowedClis).size!==allowedClis.length ||
      !allowedClis.every(cli=>isCli(cli))) return '团队 CLI 需要有效且无重复的选项。';
  if (!within(maxAgents,1,12) || !within(maxConcurrent,1,Math.min(8,Number(maxAgents)))) return '团队人数或并发上限无效。';
  if (permissionCeiling!==undefined&&permissionCeiling!=='read-only'&&permissionCeiling!=='workspace-write' ||
      defaultWorkspace!==undefined&&defaultWorkspace!=='shared'&&defaultWorkspace!=='worktree')
    return '成员权限上限需为只读或工作区可写，工作区需为共享或独立。';
  if(permissionCeiling==='workspace-write'&&defaultWorkspace==='shared')
    return '可写团队必须使用独立 worktree，禁止共享写入。';
  if (!record(budget) || !Object.keys(budget).every(key=>['maxDispatches','maxWallTimeSeconds'].includes(key)) ||
      !within(budget.maxDispatches,1,80) || !within(budget.maxWallTimeSeconds,1,14400)) return '团队派发次数或截止时间无效。';
  return '';
}
