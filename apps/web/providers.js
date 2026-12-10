let providerProfiles=webState.providers||[];
const providerKindFor=cli=>({codex:'openai',claude:'anthropic'})[cli];
async function configureProviders(){
 try{
  providerProfiles=await cliApi('providers');
  openDialog('提供方配置','<div class="libraryList">'+providerProfiles.map(profile=>
   '<button data-provider="'+esc(profile.id)+'"><b>'+esc(profile.name)+'</b><small>'+esc(profile.kind)+' · '+(profile.hasSecret?'密钥已设置':'未设置密钥')+'</small></button>').join('')+
   '</div><footer><button id="addProvider" class="dark">新增提供方</button></footer>');
  $('#addProvider').onclick=()=>editProvider();
  for(const button of dlg.querySelectorAll('[data-provider]'))button.onclick=()=>editProvider(providerProfiles.find(profile=>profile.id===button.dataset.provider));
 }catch(error){report(error.message)}
}
function editProvider(profile){
 openDialog(profile?'编辑提供方':'新增提供方','<form>'+field('name','名称',profile?.name||'')+
  select('kind','接口类型',{openai:'OpenAI Responses 兼容',anthropic:'Anthropic 兼容'},profile?.kind||'openai')+
  '<small>Anthropic 兼容提供方需要密钥才能运行。运行期间，同一用户的 Agent 可读取该密钥，请使用受限或专用密钥。</small>'+field('baseUrl','API 基础地址',profile?.baseUrl||'','url')+field('model','默认模型 ID',profile?.model||'')+
  '<label>密钥<input name="secret" type="password" autocomplete="new-password" placeholder="'+(profile?.hasSecret?'地址来源和接口类型未变时可留空':'输入密钥')+'"></label>'+
  (profile?.hasSecret?'<small>更改接口类型或地址来源时，请重新填写密钥或勾选移除旧密钥。</small><label><input type="checkbox" name="clearSecret">移除已保存的密钥</label>':'')+
  '<p id="providerFeedback" role="status"></p><footer><button type=button id="backProviders">返回</button>'+
  (profile?'<button type=button id="removeProvider">删除</button>':'')+'<span class=grow></span><button class=dark>保存</button></footer></form>');
 const form=dlg.querySelector('form');
 $('#backProviders').onclick=configureProviders;
 form.onsubmit=async event=>{
  event.preventDefault();
  const values=Object.fromEntries(new FormData(form)),{name,kind,baseUrl,model}=values;
  const secret=values.clearSecret?'':values.secret||undefined;
  try{
   await cliApi(profile?'providers/'+profile.id:'providers',profile?'PUT':'POST',{name,kind,baseUrl,model,secret});
   await configureProviders();
  }catch(error){$('#providerFeedback').textContent=error.message}
 };
 if(profile)$('#removeProvider').onclick=async()=>{
  if(!confirm('删除此提供方配置？'))return;
  try{await cliApi('providers/'+profile.id,'DELETE');await configureProviders()}
  catch(error){$('#providerFeedback').textContent=error.message}
 };
}
