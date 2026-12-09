import type { Graph } from './types.js';

/** Materialize per-node execution defaults without changing explicit choices. */
export function worktreeDefaults(graph: Graph, gitWorkspace: boolean): Graph {
  if(!gitWorkspace)return graph;
  const concurrent = new Set<string>();
  for(const channel of graph.channels??[])if(channel.kinds.includes('delegate'))concurrent.add(channel.to);
  for(const node of graph.nodes)if(node.type==='discussion'){
    for(const participant of node.participants)concurrent.add(participant);
    if(node.moderator)concurrent.add(node.moderator);
  }
  if(graph.dispatch!=='serial'){
    const outgoing=new Map<string,string[]>();
    const joins=new Set(graph.nodes.filter(node=>node.type==='join'&&node.joinMode!=='any').map(node=>node.id));
    for(const edge of graph.edges){
      const choices=outgoing.get(edge.from)??[];
      choices.push(edge.to);
      outgoing.set(edge.from,choices);
    }
    const branches=[...outgoing.values()].filter(choices=>choices.length>1).flat();
    const reached=new Set<string>();
    for(const id of branches)reached.add(id);
    for(const id of reached){
      if(joins.has(id))continue;
      concurrent.add(id);
      for(const next of outgoing.get(id)??[])reached.add(next);
    }
  }
  return {...graph,nodes:graph.nodes.map(node=>
    node.type==='agent'&&node.permission!=='read-only'&&node.workspace===undefined&&concurrent.has(node.id)
      ?{...node,workspace:'worktree'}:node)};
}
