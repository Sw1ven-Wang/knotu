import { diffGraphs } from '@knotu/core';
import type { Graph, GraphDiff } from '@knotu/core';

const touched = (value: GraphDiff['nodes']) => new Set([...value.added, ...value.removed, ...value.changed]);
const overlaps = (a: Iterable<string>, b: Set<string>) => [...a].some(id => b.has(id));
const pair = ({ from, to }: { from: string; to: string }) => from+'>'+to;

/** Merge a proposal based on a saved graph with changes made by another editor. */
export function mergePlanningGraph(base: Graph, proposed: Graph, latest: Graph): Graph | undefined {
  const proposal = diffGraphs(base,proposed), edit = diffGraphs(base,latest);
  const proposalNodes = touched(proposal.nodes), editNodes = touched(edit.nodes);
  if (overlaps(proposal.settings,new Set(edit.settings)) || overlaps(proposalNodes,editNodes)) return;
  for (const key of ['edges','channels'] as const) {
    const left = touched(proposal[key]), right = touched(edit[key]);
    if (overlaps(left,right)) return;
    const leftLinks = [...base[key] ?? [], ...proposed[key] ?? []].filter(item => left.has(item.id));
    const rightLinks = [...base[key] ?? [], ...latest[key] ?? []].filter(item => right.has(item.id));
    if (overlaps(leftLinks.map(pair),new Set(rightLinks.map(pair))) ||
        overlaps(leftLinks.flatMap(item => [item.from,item.to]),new Set(edit.nodes.removed)) ||
        overlaps(rightLinks.flatMap(item => [item.from,item.to]),new Set(proposal.nodes.removed))) return;
  }
  function merge<T extends { id: string }>(planned: T[], current: T[], proposal: GraphDiff['nodes'], edit: GraphDiff['nodes']): T[] | undefined {
    if ((proposal.orderChanged && (edit.orderChanged || edit.added.length)) || (edit.orderChanged && proposal.added.length)) return;
    const replacement = new Map(planned.map(item => [item.id,item]));
    if (proposal.orderChanged) {
      const latest = new Map(current.map(item => [item.id,item]));
      const updates = touched(proposal);
      return planned.map(item => updates.has(item.id) ? item : latest.get(item.id)).filter(item => item !== undefined);
    }
    const modified = new Set(proposal.changed), removed = new Set(proposal.removed), added = new Set(proposal.added);
    const merged = current.filter(item => !removed.has(item.id))
      .map(item => modified.has(item.id) ? replacement.get(item.id)! : item);
    let anchor = merged.length;
    for (const item of [...planned].reverse()) {
      if (added.has(item.id)) merged.splice(anchor,0,item);
      else {
        const position = merged.findIndex(existing => existing.id === item.id);
        if (position !== -1) anchor = position;
      }
    }
    return merged;
  }
  const nodes = merge(proposed.nodes,latest.nodes,proposal.nodes,edit.nodes);
  const edges = merge(proposed.edges,latest.edges,proposal.edges,edit.edges);
  const channels = merge(proposed.channels ?? [],latest.channels ?? [],proposal.channels,edit.channels);
  if (!nodes || !edges || !channels) return;
  const settings = Object.fromEntries(proposal.settings.map(key => [key,proposed[key as keyof Graph]]));
  return { ...latest, ...settings, nodes, edges, channels };
}
