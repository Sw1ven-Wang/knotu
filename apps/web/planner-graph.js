// The planner describes changes to Weave's graph. It never supplies executable code.
function planObject(value,label){
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error(label+'需要是一个对象');
  return value;
}
function planText(value,label,max=2000){
  if(typeof value!=='string'||!value.trim()||value.length>max)throw Error('请提供有效的'+label);
  return value.trim();
}
function architectureView(flow){
  const {name,goal,dispatch,limit}=flow;
  return {name,goal,dispatch,limit,nodes:flow.nodes.map(({x,y,model,...n})=>n),edges:flow.edges,channels:flow.channels??[]};
}
function compilePlan(base,change){
  const next=WeaveCore.compilePlan(base,change,{
    enabledClis:enabledCliIds(),providerProfiles,gitWorkspace:webState.status?.gitWorkspace===true,
  });
  const structure=flow=>JSON.stringify([flow.nodes.map(n=>n.id),flow.edges.map(e=>[e.from,e.to])]);
  if(change.reset||structure(base)!==structure(next))arrange(next);
  return next;
}
