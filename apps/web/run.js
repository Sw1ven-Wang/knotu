function logs(){presentLogs()}
function drawLogs(){renderLogEntries()}
function report(text){message=text;$('#status').textContent=text;drawLogs()}
function record(title,output,details){records.push({title,output,...details});if(records.length>200)records.shift();drawLogs()}
async function checkedRunRequest(workflowId,result){
 if(result.blocked)throw Error(result.issues?.filter(issue=>issue.status==='fail').map(issue=>issue.summary).join('。')||'运行前检查未通过。');
 const payload=await chooseRunProjectConfig(result.projectConfig);
 if(!payload)return null;
 return {path:'workflows/'+workflowId+'/runs?preflight='+encodeURIComponent(result.versionId),payload};
}
async function launch(){
 if(running||runAction||preflightBusy)return;
 if(!canvasDraft&&!graph.nodes.some(n=>n.type==='agent'||n.type==='approval')){openPanel('chat');return report('请先在画布上添加 CLI 或人工审批步骤。')}
 preflightBusy=true;
 try{
  const id=graph.uid, result=await preflight({show:false,committed:true});
  if(result.blocked||id!==graph.uid)return;
  if((canvasDraft||result.pendingDraft)&&!confirm('有未确认的规划草稿，本次运行使用正式版本 v'+result.versionNumber+'。'))return;
  if(result.issues.length)report('运行前检查发现 '+result.issues.length+' 项提醒，可在工具栏查看。');
  const request=await checkedRunRequest(id,result);
  if(request&&id===graph.uid)await changeRun(request.path,request.payload);
 }catch(error){report(error.message);}
 finally{preflightBusy=false;}
}
