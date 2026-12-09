const endpoints={OpenAI:'https://api.openai.com/v1/chat/completions',Gemini:'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',Anthropic:'https://api.anthropic.com/v1/messages',DeepSeek:'https://api.deepseek.com/chat/completions'}
const keys={}, usedProviders=()=>[...new Set(graph.nodes.map(n=>n.type).filter(t=>providers.includes(t)))]
let mode=graph.engine==='cli'?'cli':'live', controller
function logs(){presentLogs()}
function drawLogs(){renderLogEntries()}
function report(text){message=text;$('#status').textContent=text;drawLogs()}
function record(title,output,details){records.push({title,output,...details});if(records.length>200)records.shift();drawLogs()}
function stopRun(){controller?.abort();report('正在暂停并保存断点')}
async function launch(){
 if(running)return
 if(mode==='cli'&&!graph.nodes.some(n=>n.type==='cli')){openPanel('chat');return report('请先描述分工，让模型生成工作流，或在画布上添加 CLI 步骤。')}
 const problems=graphIssues();if(problems.length){record('配置校验',problems.join('\n'));report(problems[0]);logs();return}
 if(!graph.goal.trim()||!graph.nodes.some(n=>n.type==='end'))return report('请配置目标和结束节点')
 if(mode==='live'&&missingConnection()){settings();return}
 const reachable=new Set(),walk=[graph.nodes.find(n=>n.type==='start')?.id];
 while(walk.length){const id=walk.shift();if(!id||reachable.has(id))continue;reachable.add(id);for(const e of graph.edges.filter(e=>e.from===id))walk.push(e.to)}
 const stray=graph.nodes.find(n=>!reachable.has(n.id));if(stray){report('「'+stray.name+'」尚未接入流程');return}
 const canDeliver=new Set(),upstream=graph.nodes.filter(n=>n.type==='end').map(n=>n.id);
 while(upstream.length){
  const id=upstream.pop();if(canDeliver.has(id))continue;
  canDeliver.add(id);for(const e of graph.edges.filter(e=>e.to===id))upstream.push(e.from);
 }
 const trapped=graph.nodes.find(n=>!canDeliver.has(n.id));
 if(trapped)return report('「'+trapped.name+'」还没有通往交付节点的路径，请连接下一步')
 if(snapshot&&!confirm('开始新运行会替换现有断点。继续吗？'))return
 if(mode==='cli'&&!(await cliReady()))return
 run()
}
