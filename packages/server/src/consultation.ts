import { consultationOnly } from '@weave/core';
import type { AgentNode, Graph } from '@weave/core';
import type { Tool } from './agent-tools.js';

export const questionLimit=4000, answerLimit=8000, contextBytes=16*1024;
export const consultationNotice='咨询使用独立只读会话，不保证调出目标原会话的记忆。';
export const answerTool:Tool={
  name:'weave_answer',description:'回答当前咨询一次，收到成功回复后结束回合。',
  inputSchema:{type:'object',properties:{askId:{type:'string'},answer:{type:'string',minLength:1,maxLength:answerLimit}},
    required:['askId','answer']},
};

export function consultationNode(node:AgentNode):AgentNode {
  return {id:node.id,name:node.name,cli:node.cli,type:'agent',model:node.model,providerProfile:node.providerProfile,
    prompt:'回答本回合的咨询问题。目标角色说明仅供参考。请将建议作为文本提交。',
    permission:'read-only',delivery:'single',sessionPolicy:'fresh',workspace:'shared',
    timeoutSeconds:node.timeoutSeconds,idleTimeoutSeconds:node.idleTimeoutSeconds,fields:[{name:'answer',type:'string'}]};
}

export function preflightAgent(graph:Graph,node:AgentNode):AgentNode {
  return consultationOnly(graph,node.id)?consultationNode(node):node;
}
