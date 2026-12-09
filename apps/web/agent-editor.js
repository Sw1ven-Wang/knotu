function placeSingle(n){
  rememberDesign();
  n.x=Math.max(0,...graph.nodes.map(node=>node.x));n.y=Math.max(0,...graph.nodes.map(node=>node.y))+140;
  graph.nodes.push(n);save();shell();draw();refitViewport();
}
function nextStepOptions(n){
  if(n.type==='end')return '';
  const choices=graph.nodes.filter(other=>other!==n&&other.type!=='start');
  if(!choices.length)return '';
  return '<details class="settingsDetails"><summary>连接现有步骤</summary>'+select('connectTo','下一步',Object.fromEntries(choices.map(other=>[other.id,other.name])),'')+
    '<button type="button" id="connectStep">编辑这条连线</button></details>';
}
