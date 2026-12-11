const onboardingKey='weave.onboarding.v1.'+(webState.status?.workspace??location.origin);
let onboardingPhase='environment',onboardingChecks, onboardingBusy=false,onboardingError='',onboardingExample;
let onboardingForced=false;

function onboardingState(){
 try{return JSON.parse(localStorage.getItem(onboardingKey))||{};}
 catch{return {};}
}
function setOnboarding(value){
 localStorage.setItem(onboardingKey,JSON.stringify(value));
 paintPlannerMessages();
}
function restartOnboarding(){
 onboardingForced=true;onboardingPhase='environment';onboardingChecks=undefined;onboardingError='';onboardingExample=undefined;
 localStorage.removeItem(onboardingKey);
 if(dlg.open)dlg.close();
 openPanel('chat');
}
async function checkOnboarding(){
 if(onboardingBusy)return;
 onboardingBusy=true;onboardingError='';paintPlannerMessages();
 try{
  const [report,status]=await Promise.all([cliApi('environment?refresh=1'),cliApi('status')]);
  cliHost=status;paintCliConnection();
  onboardingChecks=report.checks;
  onboardingPhase='directory';
 }catch(error){onboardingError=error.message;}
 finally{onboardingBusy=false;paintPlannerMessages();}
}
function onboardingDrivers(){
 return readyTemplateClis().filter(id=>!(onboardingChecks??[]).some(check=>
  [id+'.install',id+'.login',id+'.permission.read-only'].includes(check.id)&&check.status==='fail'));
}
async function runOnboarding(cli){
 if(onboardingBusy||!onboardingDrivers().includes(cli))return;
 onboardingBusy=true;onboardingError='';paintPlannerMessages();
 try{
  await flushWorkflow();
  if(onboardingExample?.cli!==cli){
   const graph=createReadOnlyAuditDesign([cli],true);
   const saved=await cliApi('workflows','POST',{graph});
   onboardingExample={...saved,cli};
  }
  const {id}=onboardingExample;
  const preflight=await cliApi('workflows/'+id+'/preflight','POST');
  if(preflight.blocked)throw Error(preflight.issues.filter(issue=>issue.status==='fail').map(issue=>issue.summary).join('。')||'运行前检查未通过。');
  const choice=await chooseRunProjectConfig(preflight.projectConfig);
  if(!choice){onboardingBusy=false;paintPlannerMessages();return;}
  const run=await cliApi('workflows/'+id+'/runs?preflight='+encodeURIComponent(preflight.versionId),'POST',choice);
  setOnboarding({status:'completed',workflowId:id,runId:run.id});
  sessionStorage.setItem(selectedWorkflowKey,id);
  sessionStorage.setItem('weave.panel.'+id,'chat');
  location.reload();
 }catch(error){onboardingError=error.message;onboardingBusy=false;paintPlannerMessages();}
}
function onboardingCard(){
 const saved=onboardingState();
 if(saved.status==='completed'){
  if(saved.workflowId!==graph.uid||currentRun?.id!==saved.runId||currentRun.status!=='done'||!currentRun.outputs.length)return;
  const step=graph.nodes.find(isTaskNode);
  if(!step)return;
  const card=planCard('项目速览已交付','circle-check','<p>打开执行节点查看提示词、会话记录和终端续接方式。</p>','onboardingCard');
  planActions(card,planButton('查看 Agent 会话',()=>openNodeSession(step),true),
   planButton('关闭引导',()=>setOnboarding({status:'closed'})));
  return card;
 }
 if(saved.status||!onboardingForced&&webState.designs.some(entry=>entry.hasRuns))return;
 const ready=onboardingDrivers(),directory=esc(cliHost?.workspace??webState.status?.workspace);
 const alert=onboardingError?'<p role="alert">'+esc(onboardingError)+'</p>':'';
 const intro={
  environment:'<p>先免费检查 CLI 的安装、登录和权限状态。</p>',
  directory:'<p>请确认 Agent 将读取的项目目录。</p><code class="onboardingDirectory">'+directory+'</code>'+
   '<p>'+ (ready.length?'已就绪 · '+ready.map(id=>esc(cliTools[id].title)).join('、'):'暂无就绪 CLI，请查看环境检测。')+'</p>',
  preview:'<p>开始 → 只读速览 → 交付报告。Agent 会读取 README 和主要入口，并在编排对话下方交付。</p>'+
   '<label>执行 CLI<select aria-label="执行 CLI">'+planOptions(Object.fromEntries(ready.map(id=>[id,cliTools[id].title])),ready[0])+'</select></label>',
 }[onboardingPhase];
 const card=planCard('快速上手','workflow',intro+'<small>启动只读项目速览将消耗 1 次模型调用。</small>'+alert,'onboardingCard');
 const main=onboardingPhase==='environment'?planButton('检测环境',checkOnboarding,true):
  onboardingPhase==='directory'?planButton(ready.length?'确认项目目录':'打开环境检测',()=>{
   if(!ready.length)return openEnvironment();
   onboardingPhase='preview';paintPlannerMessages();
  },true):planButton('运行只读项目速览',()=>runOnboarding(card.querySelector('select').value),true);
 main.disabled=onboardingBusy;
 const skip=planButton('跳过引导',()=>setOnboarding({status:'skipped'}));
 skip.disabled=onboardingBusy;
 planActions(card,main,skip);
 return card;
}
