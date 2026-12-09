// A field map belongs to one edge. Its ordered bubbles are independent of the node contracts.
const mergeChoices={
 number:{sum:'求和',min:'最小值',max:'最大值',mean:'平均值'},
 boolean:{all:'全部为真',any:'任一为真'}
};
function acceptsOutput(source,target){
 return source.type===target.type||target.type==='array'||target.type==='object';
}
function edgeInputFields(edge,map=edge.fieldMap,to=find(edge.to),from=find(edge.from)){
 if(isTaskNode(to))return to.inputs??[goalInput()];
 if(map)return map.messageFields??[];
 const fields=schema(from);
 return (edge.bindings??fields.map(f=>({source:f.name,target:f.name}))).map(b=>({
   name:b.target,type:fields.find(f=>f.name===b.source)?.type,note:'接收的消息字段'
 }));
}
function defaultFieldMap(edge,from=find(edge.from),to=find(edge.to)){
 const outputs=schema(from),inputs=edgeInputFields(edge,null,to,from);
 const links=[],message=edge.bindings??outputs.map(f=>({source:f.name,target:f.name}));
 if(isTaskNode(to)){
  for(const f of inputs){
   const override=edge.inputMap?.[f.name];
   const direct=outputs.find(s=>from.id+'.'+s.name===f.source||(s.publish&&'var.'+s.publish===f.source));
   if(override||direct)links.push({source:override||direct.name,target:f.name});
   else if(f.source==='var.incoming')for(const b of message)links.push({source:b.source,target:f.name,key:b.target});
  }
 }else for(const b of message)links.push({source:b.source,target:b.target});
 const used=new Set(links.map(p=>p.source));
 const names=outputs.filter(f=>used.has(f.name)||!links.length).map(f=>f.name);
 for(const name of used)if(!names.includes(name))names.push(name);
 return {outputs:names,inputs:inputs.map(f=>f.name),links,
   ...(!isTaskNode(to)?{messageFields:inputs}:{})};
}
function localFieldInput(input,from){
 return input.source==='var.incoming'||input.source?.startsWith(from.id+'.')||
   schema(from).some(f=>f.publish&&input.source==='var.'+f.publish);
}
function fieldMapIssue(edge,map=edge.fieldMap,from=find(edge.from),to=find(edge.to)){
 if(!map||!Array.isArray(map.outputs)||!Array.isArray(map.inputs)||!Array.isArray(map.links))return '字段映射格式无效';
 if(!isTaskNode(to)&&(!Array.isArray(map.messageFields)||map.messageFields.some(f=>!f||!validFieldName(f.name)||!Object.hasOwn(types,f.type))||
   new Set(map.messageFields.map(f=>f.name)).size!==map.messageFields.length))return '接收的消息字段无效或重复';
 const outputs=new Map(schema(from).map(f=>[f.name,f])),inputs=new Map(edgeInputFields(edge,map,to).map(f=>[f.name,f]));
 for(const [names,fields,label] of [[map.outputs,outputs,'上游输出'],[map.inputs,inputs,'下游输入']]){
  if(new Set(names).size!==names.length)return label+'气泡重复';
  for(const name of names)if(!fields.has(name)||!Object.hasOwn(types,fields.get(name).type))return label+'「'+name+'」已失效';
 }
 const left=new Set(map.outputs),right=new Set(map.inputs),seen=new Set(),keys=new Map();
 for(const link of map.links){
  if(!link||!left.has(link.source)||!right.has(link.target))return '连线端点必须是两侧已选择的真实字段';
  const {source,target}=link,id=source+'>'+target+'>'+(link.key??source);
  if(seen.has(id))return '重复连线 '+source+' → '+target;
  seen.add(id);
  if(!acceptsOutput(outputs.get(source),inputs.get(target)))return source+' → '+target+' 类型不匹配';
  if(link.key!==undefined&&(inputs.get(target).type!=='object'||!validFieldName(link.key)))return '对象中的接收字段名无效';
  if(inputs.get(target).type==='object'){
   const member=link.key??source,names=keys.get(target)??new Set();
   if(names.has(member))return target+' 中的字段 '+member+' 重复';
   names.add(member);keys.set(target,names);
  }
 }
 if(map.reducers!=null&&(typeof map.reducers!=='object'||Array.isArray(map.reducers)))return '合并方式无效';
 for(const [name,mode] of Object.entries(map.reducers??{}))if(!right.has(name)||!Object.hasOwn(mergeChoices[inputs.get(name)?.type]??{},mode))return '「'+name+'」的合并方式无效';
 return '';
}
function combineFieldValues(field,links,data,mode){
 const values=links.map(p=>data[p.source]);
 if(values.length===1&&!links[0].key&&matchesFieldType(field.type,values[0]))return values[0];
 switch(field.type){
 case 'object':return Object.fromEntries(links.map((p,i)=>[p.key??p.source,values[i]]));
 case 'array':return values.flat(1);
 case 'string':return values.join('\n\n');
 case 'number':
  if(mode==='min')return Math.min(...values);
  if(mode==='max')return Math.max(...values);
  return values.reduce((sum,v)=>sum+(mode==='mean'?v/values.length:v),0);
 case 'boolean':return mode==='any'?values.some(Boolean):values.every(Boolean);
 }
}
function mappedMessage(edge,data){
 const map=edge.fieldMap,issue=fieldMapIssue(edge);
 if(issue)throw Error(issue);
 const fields=Object.create(null),sources=new Map(schema(find(edge.from)).map(f=>[f.name,f]));
 const targets=new Map(edgeInputFields(edge).map(f=>[f.name,f]));
 const order=new Map(map.outputs.map((name,i)=>[name,i])),groups=new Map();
 for(const l of map.links){
  if(!Object.hasOwn(data,l.source)||!matchesFieldType(sources.get(l.source).type,data[l.source]))throw Error('上游输出「'+l.source+'」缺失或类型不匹配');
  if(!groups.has(l.target))groups.set(l.target,[]);
  groups.get(l.target).push(l);
 }
 for(const name of map.inputs){
  const links=groups.get(name);
  if(!links)continue;
  links.sort((a,b)=>order.get(a.source)-order.get(b.source));
  const target=targets.get(name),value=combineFieldValues(target,links,data,map.reducers?.[name]);
  if(!matchesFieldType(target.type,value))throw Error('输入「'+name+'」的合并结果无效');
  fields[name]=value;
 }
 return fields;
}
function fieldMapReceipt(edge){
 return '<div class="receiptRows">'+(edge.fieldMap.links.map(l=>'<div><span>'+esc(l.source)+'</span>'+I['chevron-right']+'<b>'+esc(l.target)+'</b></div>').join('')||'<small>这条连线未传递上游字段。</small>')+'</div>';
}
