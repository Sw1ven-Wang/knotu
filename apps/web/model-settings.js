const connectionSecrets=new Map();
const serviceNames={OpenAI:'OpenAI',DeepSeek:'DeepSeek',Gemini:'Gemini',Anthropic:'Anthropic',Compatible:'兼容模型服务（含本机）'};
const sharedDefault={shared:true,provider:'OpenAI',model:'',base:''};
const modelBrands={
  OpenAI:{name:'OpenAI',logo:'openai',color:'neutral',models:/^(?:gpt|chatgpt|o[134])(?=[\d.\s_:-]|$)/i},
  Gemini:{name:'Gemini',logo:'gemini-color',color:'blue',models:/^gemini(?=[\d.\s_:-]|$)/i},
  DeepSeek:{name:'DeepSeek',logo:'deepseek-color',color:'blue',models:/^deepseek(?=[\d.\s_:-]|$)/i},
  Anthropic:{name:'Claude（Anthropic）',logo:'claude-color',color:'peach',models:/^claude(?=[\d.\s_:-]|$)/i},
  Qwen:{name:'通义千问',logo:'qwen-color',color:'lilac',models:/^(?:qwen|qwq|qvq)(?=[\d.\s_:-]|$)/i},
  Mistral:{name:'Mistral',logo:'mistral-color',color:'peach',models:/^(?:mistral|mixtral|ministral|codestral|devstral|magistral|pixtral)(?=[\d.\s_:-]|$)/i},
  Llama:{name:'Llama（Meta）',logo:'meta-color',color:'blue',models:/^llama(?=[\d.\s_:-]|$)/i},
  Grok:{name:'Grok',logo:'grok',color:'neutral',models:/^grok(?=[\d.\s_:-]|$)/i}
};
function connectionFor(n){
  const config={...sharedDefault,...graph.connection};
  if(config.shared===false||n.useOwnModel)return {provider:n.type,model:n.model||'',base:''};
  return config;
}
function connectionBrand(connection){
  const model=(connection.model||'').trim();
  const modelId=model.split('/').at(-1);
  const brand=connection.provider==='Compatible'
    ?Object.values(modelBrands).find(brand=>brand.models.test(modelId))
    :modelBrands[connection.provider];
  const mark=brand||{name:'兼容模型服务',icon:'plug',color:'neutral'};
  return {...mark,modelLabel:model?mark.name+' · '+model:mark.name};
}
function agentBrand(n){
  return connectionBrand(connectionFor(n));
}
function mountProviderMark(menu,modelInput){
  const wrap=document.createElement('span'),mark=document.createElement('span');
  wrap.className='providerSelect';mark.className='selectMark';mark.setAttribute('aria-hidden','true');
  menu.before(wrap);wrap.append(mark,menu);
  const refresh=()=>{mark.innerHTML=roleBadge(connectionBrand({provider:menu.value,model:modelInput.value}))};
  menu.addEventListener('change',refresh);modelInput.addEventListener('input',refresh);
  refresh();return refresh;
}
function serviceUrl(c){
  if(c.provider!=='Compatible')return endpoints[c.provider];
  const url=new URL(c.base.trim());
  if(url.username||url.password||url.search||url.hash||(!['https:'].includes(url.protocol)&&!(url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname))))throw Error('请输入 HTTPS 服务地址；本机可使用 http://127.0.0.1');
  return url.href.replace(/\/+$/,'')+'/chat/completions';
}
function secretFor(c){return c.provider==='Compatible'?connectionSecrets.get(serviceUrl(c))||'':keys[c.provider]||''}
function rememberSecret(c,value){
  if(c.provider==='Compatible')connectionSecrets.set(serviceUrl(c),value);
  else keys[c.provider]=value;
}
function serviceHeaders(c){
  const secret=secretFor(c);
  if(c.provider==='Anthropic')return {'Content-Type':'application/json','x-api-key':secret,'anthropic-version':'2023-06-01','anthropic-dangerous-direct-browser-access':'true'};
  return {'Content-Type':'application/json',...(secret?{Authorization:'Bearer '+secret}:{})};
}
function needsSecret(c){return c.provider!=='Compatible'}
async function availableModels(c,secret){
  const endpoint=serviceUrl(c).replace(/\/(chat\/completions|messages)$/,'/models');
  const headers=c.provider==='Anthropic'?{'x-api-key':secret,'anthropic-version':'2023-06-01','anthropic-dangerous-direct-browser-access':'true'}:secret?{Authorization:'Bearer '+secret}:{};
  const r=await fetch(endpoint,{headers,redirect:'error',signal:AbortSignal.timeout(18000)});
  if(!r.ok)throw Error('读取模型失败（HTTP '+r.status+'）');
  const body=await r.json(),ids=(body.data||[]).map(item=>item.id).filter(id=>typeof id==='string');
  if(!ids.length)throw Error('服务没有返回模型列表，请直接填写可用模型名');
  const priority=id=>/(embedding|whisper|tts|audio|image|moderation|rerank|video)/i.test(id)?3:/mini|flash|haiku|chat/i.test(id)?0:1;
  return ids.sort((a,b)=>priority(a)-priority(b)||a.localeCompare(b));
}
function settings(){
  if(running)return;
  if(graph.engine==='cli')return cliSettings();
  const config={...sharedDefault,...graph.connection};
  form('运行设置','<div id="serviceForm">'+select('provider','团队共用模型服务',serviceNames,config.provider)+
    '<div id="addressLine">'+field('base','兼容服务地址（含 /v1）',config.base)+'</div>'+field('secret','API Key · 仅本次打开期间使用','','password')+
    '<label>模型<input name="model" list="modelOptions" value="'+esc(config.model)+'" placeholder="选择或填写模型名"></label><datalist id="modelOptions"></datalist>'+
    '<button type=button id="discoverModels">'+I.plug+'获取可用模型</button><p id="connectionMessage" class=muted aria-live=polite></p></div>'+
    '<details class="settingsDetails"><summary>高级运行选项</summary>'+select('dispatch','步骤执行方式',{pipeline:'不同助手可以同时处理',serial:'全流程一次处理一步'},graph.dispatch||'pipeline')+
    field('limit','每次最多执行步数（0 为不限）',graph.limit,'number')+
    select('shared','语言模型分配',{yes:'整个团队共用连接',no:'分别使用每个节点指定的模型'},config.shared===false?'no':'yes')+
    '<details><summary>各提供商密钥</summary>'+providers.map(p=>field('key_'+p,p,keys[p]||'','password')).join('')+'</details></details><div class="checkMessage" id="settingsError"></div>',v=>{
      const err=$('#settingsError'),limit=Number(v.limit);
      if(!Number.isSafeInteger(limit)||limit<0){err.textContent='请输入有效的步数上限';return false}
      const next={shared:v.shared!=='no',provider:v.provider,model:v.model.trim(),base:v.base.trim()};
      try{
        if(next.shared){
          serviceUrl(next);
          if(!next.model)throw Error('请获取可用模型或填写模型名');
          if(needsSecret(next)&&!v.secret.trim())throw Error('请填写此模型服务的密钥');
        }
        providers.forEach(p=>keys[p]=v['key_'+p]?.trim()||'');
        if(next.shared&&(next.provider!=='Compatible'||next.base))rememberSecret(next,v.secret.trim());
      }catch(error){err.textContent=error.message;return false}
      graph.connection=next;graph.dispatch=v.dispatch;graph.limit=limit;graph.engine='live';mode='live';return true;
    });
  const formEl=dlg.querySelector('form'),controls=formEl.elements;
  const refreshBrand=mountProviderMark(controls.provider,controls.model);
  let pending=0;
  function activeConfig(){return {provider:controls.provider.value,base:controls.base.value.trim()}}
  function refresh(providerChanged){
    const c=activeConfig();
    $('#addressLine').hidden=c.provider!=='Compatible';
    if(providerChanged){pending++;controls.model.value='';$('#modelOptions').replaceChildren();$('#connectionMessage').textContent='';refreshBrand()}
    try{controls.secret.value=secretFor(c)}catch{controls.secret.value=''}
  }
  controls.provider.onchange=()=>refresh(true);
  controls.base.oninput=()=>{pending++;controls.secret.value='';controls.model.value='';$('#modelOptions').replaceChildren();refreshBrand()};
  $('#discoverModels').onclick=async()=>{
    const version=++pending;
    const button=$('#discoverModels'),info=$('#connectionMessage');button.disabled=true;info.textContent='正在读取模型列表…';
    try{const names=await availableModels(activeConfig(),controls.secret.value.trim());if(version!==pending||!button.isConnected)return;
      $('#modelOptions').replaceChildren(...names.map(name=>new Option(name,name)));if(!names.includes(controls.model.value))controls.model.value=names[0];refreshBrand();info.textContent='已读取 '+names.length+' 个模型，可在上方选择。';
    }catch(error){if(version===pending)info.textContent=error.message}finally{button.disabled=false}
  };
  refresh(false);
}
function responseSchema(n,stream){
  const properties=Object.fromEntries(schema(n).map(f=>[f.name,{type:f.type,description:f.note||f.name,...(f.type==='array'?{items:{type:'string'}}:{})}]));
  const item={type:'object',properties,required:Object.keys(properties),additionalProperties:false};
  return stream?{type:'object',properties:{item,done:{type:'boolean'},cursor:{type:'string'}},required:['item','done','cursor'],additionalProperties:false}:item;
}
async function invoke(n,input,signal){
  const c=connectionFor(n),url=serviceUrl(c);
  const schemaDef=responseSchema(n,!!input.sequence);
  const directive=n.role==='custom'?'按任务目标和收到的输入履行职责。简洁作答，遵守下列 JSON Schema。':'按下列 JSON Schema 输出一个 JSON 对象。仅使用用户材料，保留原文中的数字和名称。';
  let instruction=n.prompt+'\n'+directive+'\n'+JSON.stringify(schemaDef);
  instruction+=modelCriteria(n);
  if(input.sequence)instruction+='\n逐条交付，按 cursor 延续。本条为最终条目时 done=true。';
  let content=JSON.stringify(input);
  if(n.role==='custom'){
    const labels={goal:'本次目标',material:'任务输入',handoff:'上一步交付'};
    const entries=Object.entries(input.inputs).map(([name,value])=>(labels[name]||name)+'\n'+(typeof value==='string'?value:JSON.stringify(value)));
    content=entries.join('\n\n')+'\n\n请执行你的职责，并按约定字段返回结果。';
    if(input.round>1||input.sequence)content+='\n运行进度 '+JSON.stringify({round:input.round,sequence:input.sequence,cursor:input.cursor});
  }
  const messages=[{role:'user',content}];
  let body={model:c.model,messages:[{role:'system',content:instruction},...messages]};
  if(c.provider==='Anthropic')body={model:c.model,messages,system:instruction,max_tokens:2048};
  if(c.provider==='Compatible')body.response_format={type:'json_schema',json_schema:{name:'relay_deliverable',schema:schemaDef}};
  const response=await fetch(url,{method:'POST',headers:serviceHeaders(c),body:JSON.stringify(body),signal,redirect:'error'});
  if(!response.ok)throw Error(serviceNames[c.provider]+' 请求失败（HTTP '+response.status+'）');
  const raw=await response.json(),answer=c.provider==='Anthropic'?raw.content?.filter(x=>x.type==='text').map(x=>x.text).join(''):raw.choices?.[0]?.message?.content;
  let result;
  try{result=JSON.parse(String(answer??'').trim().replace(/^\x60{3}(?:json)?\s*/i,'').replace(/\s*\x60{3}$/,''))}catch{throw Error('模型未返回可读取的结构化成果，可调整角色要求或模型后恢复')}
  if(!result||typeof result!=='object'||Array.isArray(result))throw Error('模型返回的交付格式不匹配');
  if(input.sequence)return result;
  return Object.fromEntries(schema(n).map(f=>[f.name,result[f.name]]));
}
function missingConnection(){
  for(const n of graph.nodes.filter(n=>providers.includes(n.type))){
    const c=connectionFor(n);
    try{if(!c.model.trim()||(needsSecret(c)&&!secretFor(c)))return n;serviceUrl(c)}catch{return n}
  }
  return null;
}

