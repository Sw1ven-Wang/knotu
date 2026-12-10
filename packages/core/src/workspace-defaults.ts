import { phaseRule } from './routing.js';
import type { Condition, Edge, Graph, Phase } from './types.js';

function canCoincide(left:Condition,right:Condition):boolean {
  if(left.op==='never'||right.op==='never')return false;
  const field=(rule:Condition)=>rule.field||(rule.op==='contains'?'output':'score');
  if(field(left)!==field(right))return true;
  if(left.op==='equals'&&right.op==='equals')return left.value===right.value;
  if(right.op==='lt'&&left.op==='gte')return Number(left.value)<Number(right.value);
  if(left.op==='lt'&&right.op==='gte')return Number(right.value)<Number(left.value);
  if(left.op==='equals'&&(right.op==='gte'||right.op==='lt')){
    const value=Number(left.value), bound=Number(right.value);
    return !Number.isFinite(value)||(right.op==='gte'?value>=bound:value<bound);
  }
  if(right.op==='equals'&&(left.op==='gte'||left.op==='lt'))return canCoincide(right,left);
  return true;
}

function branchDestinations(routes:Edge[],phase:Phase):string[] {
  const live=routes.filter(edge=>phaseRule(edge,phase).op!=='never');
  return live.filter((edge,index)=>live.some((other,otherIndex)=>
    index!==otherIndex&&canCoincide(phaseRule(edge,phase),phaseRule(other,phase)))).map(edge=>edge.to);
}

/** Materialize per-node execution defaults without changing explicit choices. */
export function worktreeDefaults(graph: Graph, gitWorkspace: boolean, legacy=false): Graph {
  if(!gitWorkspace)return graph;
  const concurrent = new Set<string>();
  for(const channel of graph.channels??[])if(channel.kinds.some(kind=>kind==='delegate'||!legacy&&kind==='message'))concurrent.add(channel.to);
  for(const node of graph.nodes)if(node.type==='discussion'){
    for(const participant of node.participants)concurrent.add(participant);
    if(node.moderator)concurrent.add(node.moderator);
  }
  if(graph.dispatch!=='serial'){
    const outgoing=new Map<string,Edge[]>();
    const joins=new Set(graph.nodes.filter(node=>node.type==='join'&&node.joinMode!=='any').map(node=>node.id));
    for(const edge of graph.edges){
      const choices=outgoing.get(edge.from)??[];
      choices.push(edge);
      outgoing.set(edge.from,choices);
    }
    const phases=legacy?[undefined]:['first','rework'] as const;
    for(const phase of phases){
      const reached=new Set([...outgoing.values()].flatMap(routes=>phase?
        branchDestinations(routes,phase):routes.length>1?routes.map(edge=>edge.to):[]));
      for(const id of reached){
        if(joins.has(id))continue;
        concurrent.add(id);
        for(const next of outgoing.get(id)??[]){
          if(!phase||phaseRule(next,phase).op!=='never')reached.add(next.to);
        }
      }
    }
  }
  return {...graph,nodes:graph.nodes.map(node=>
    node.type==='agent'&&node.permission!=='read-only'&&node.workspace===undefined&&concurrent.has(node.id)
      ?{...node,workspace:'worktree'}:node)};
}
