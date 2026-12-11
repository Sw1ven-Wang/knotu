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
  const choice=await chooseRunProjectConfig(result.projectConfig);
  if(choice&&id===graph.uid)await changeRun(path,choice);
 }catch(error){report(error.message);}
 finally{preflightBusy=false;}
}
