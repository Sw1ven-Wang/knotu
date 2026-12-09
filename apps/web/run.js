function logs(){presentLogs()}
function drawLogs(){renderLogEntries()}
function report(text){message=text;$('#status').textContent=text;drawLogs()}
function record(title,output,details){records.push({title,output,...details});if(records.length>200)records.shift();drawLogs()}
async function launch(){
 if(running||runAction)return;
 if(!graph.nodes.some(n=>n.type==='agent')){openPanel('chat');return report('请先描述分工，让模型生成工作流，或在画布上添加 CLI 步骤。')}
 const problems=WeaveCore.validateGraph(graph);
 const configuration=problems.filter(issue=>!['start','end','unreachable','undeliverable'].includes(issue.code));
 if(configuration.length){record('配置校验',configuration.map(issue=>issue.message).join('\n'));report(configuration[0].message);logs();return}
 if(!graph.goal.trim())return report('请配置目标和结束节点');
 if(problems.length)return report(problems[0].message);
 const missing=graph.nodes.find(n=>n.type==='agent'&&!cliTools[n.cli]);
 if(missing){report('请为「'+missing.name+'」选择执行工具');editCliStep(missing);return}
 try{await flushWorkflow();await changeRun('workflows/'+graph.uid+'/runs')}
 catch(error){report(error.message)}
}
