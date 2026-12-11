function logs(){presentLogs()}
function drawLogs(){renderLogEntries()}
function report(text){message=text;$('#status').textContent=text;drawLogs()}
function record(title,output,details){records.push({title,output,...details});if(records.length>200)records.shift();drawLogs()}
async function launch(){
 if(running||runAction||preflightBusy)return;
 if(!canvasDraft&&!graph.nodes.some(n=>n.type==='agent'||n.type==='approval')){openPanel('chat');return report('请先在画布上添加 CLI 或人工审批步骤。')}
 preflightBusy=true;
 try{
  const id=graph.uid, result=await preflight({show:false,committed:true});
  if(result.blocked||id!==graph.uid)return;
  if((canvasDraft||result.pendingDraft)&&!confirm('有未确认的规划草稿，本次运行使用正式版本 v'+result.versionNumber+'。'))return;
  if(result.issues.length)report('运行前检查发现 '+result.issues.length+' 项提醒，可在工具栏查看。');
  const path='workflows/'+id+'/runs?preflight='+encodeURIComponent(result.versionId);
  const config=result.projectConfig;
  if(config?.pending||config?.issue){
   openDialog('运行前确认项目配置',projectConfigDetails(config));
   const choose=mode=>{
    dlg.close();
    if(id===graph.uid)changeRun(path,{projectConfigRevision:config.revision,projectConfigMode:mode});
   };
   dlg.append(planButton('使用受限模式运行',()=>choose('restricted')),
    planButton('信任当前状态并运行',()=>choose('trust'),true));
   return;
  }
  await changeRun(path);
 }catch(error){report(error.message);}
 finally{preflightBusy=false;}
}
