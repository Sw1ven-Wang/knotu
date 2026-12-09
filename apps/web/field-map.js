const {mergeChoices,acceptsOutput,localFieldInput}=WeaveCore;
const edgeInputFields=(edge,map=edge.fieldMap,to=find(edge.to),from=find(edge.from))=>WeaveCore.edgeInputFields(edge,map,to,from);
const defaultFieldMap=(edge,from=find(edge.from),to=find(edge.to))=>WeaveCore.defaultFieldMap(edge,from,to);
const fieldMapIssue=(edge,map=edge.fieldMap,from=find(edge.from),to=find(edge.to))=>WeaveCore.fieldMapIssue(graph,edge,map,from,to);
function fieldMapReceipt(edge){
 return '<div class="receiptRows">'+(edge.fieldMap.links.map(l=>'<div><span>'+esc(l.source)+'</span>'+I['chevron-right']+'<b>'+esc(l.target)+'</b></div>').join('')||'<small>这条连线未传递上游字段。</small>')+'</div>';
}
