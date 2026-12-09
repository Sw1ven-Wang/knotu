const openAgentLibrary=(()=>{
  const checks=new Map();
  function cancelRemote(check){
    if(check.submitted&&!check.cancelling)check.cancelling=cliApi('jobs/'+check.job,'DELETE',null,check.pair).catch(()=>{});
    return check.cancelling;
  }
  function stop(id){
    const check=checks.get(id);
    checks.delete(id);
    if(check?.state==='testing')cancelRemote(check);
  }
  function hint(error,tool){
    const text=error.message;
    if(error.connectionLost)return text;
    if(/quota|rate.limit|额度|余额|429/i.test(text))return '模型服务暂时无法接受请求，请检查额度或稍后重试。';
    if(/\b40[13]\b|unauthori|forbidden|authenticat|credential|not logged|log.?in|sign.?in|登录|认证/i.test(text))return '请检查项目电脑上该 CLI 的登录状态，然后重试。';
    if(/超时|等候时间|timed? ?out/i.test(text))return '模型响应超时，可以稍后重试。';
    if(/答复|响应内容|JSON/.test(text))return 'CLI 已返回响应，但内容未通过连通性校验，请再试一次。';
    if(/8 个步骤/.test(text))return text;
    return '调用失败。请在项目电脑上运行 '+tool.command+' 查看提示后重试。';
  }
  function paint(){
    for(const [id,check] of checks){
      if(check.pair!==cliPair||check.workspace!==cliHost?.workspace||!cliHost?.tools[id]||!cliHost.plannerVersion)stop(id);
    }
    const root=$('#agentLibrary');
    if(!root||!dlg.open)return;
    const busy=root.dataset.scanning==='true';
    const hostName=root.querySelector('#agentHostName'),path=root.querySelector('#agentHostPath');
    hostName.textContent=busy?'正在检测本机连接器':cliHost?'已连接本机工作区':cliPair?'本机连接器未连接':'工作区未配对';
    path.textContent=cliHost?.workspace||(cliPair?'请确认连接器正在运行。':'配对后可检测项目电脑上的 CLI。');
    path.title=cliHost?.workspace||'';
    const action=root.querySelector('#agentScan');
    action.textContent=cliPair?'刷新状态':'连接工作区';action.disabled=busy;
    for(const row of root.querySelectorAll('[data-agent-tool]')){
      const id=row.dataset.agentTool,tool=cliTools[id],check=checks.get(id);
      const test=row.querySelector('button'),install=row.querySelector('a');
      let state='idle',label='待配对',detail='';
      if(busy){label='检测中'}
      else if(!cliHost){label=cliPair?'无法检测':'待配对'}
      else if(!cliHost.tools[id]){label='未检测到 CLI';detail='项目电脑未找到 '+tool.command+' 命令。'}
      else if(!cliHost.plannerVersion){label='已检测到 CLI';detail='更新本机连接器后可测试模型响应。'}
      else if(check){
        state=check.state;
        label={testing:'测试中',ok:'已连通',failed:'测试失败'}[state];
        detail=check.detail;
      }else{label='已检测到 CLI';detail='等待测试模型响应。'}
      row.dataset.state=state;
      row.querySelector('.probeState').textContent=label;
      row.querySelector('.probeDetail').textContent=detail;
      install.hidden=busy||!cliHost||!!cliHost.tools[id];
      test.hidden=!install.hidden;
      test.disabled=busy||!cliHost?.tools[id]||!cliHost.plannerVersion;
      test.textContent=state==='testing'?'取消测试':check?'重新测试':'测试连接';
      test.setAttribute('aria-label',test.textContent+' · '+tool.title);
    }
  }
  async function testConnection(id){
    if(checks.get(id)?.state==='testing'){stop(id);paint();return}
    if(!cliPair||!cliHost?.tools[id]||!cliHost.plannerVersion)return;
    const job=key(),challenge=job.slice(0,8);
    const check={job,pair:cliPair,workspace:cliHost.workspace,state:'testing',detail:'正在等待模型回复。',submitted:false};
    checks.set(id,check);paint();
    const path='jobs/'+job;
    try{
      // The connector's planning adapter runs in an isolated temporary workspace.
      const body={id:job,cli:id,task:'执行连通性测试。将输入中的 code 原样填入 reply，只返回这个 JSON 对象。',
        inputs:{code:challenge},fields:[def('reply','string','原样返回输入中的 code')],round:1,stream:false};
      let result=await cliApi('plans','POST',body,check.pair);
      check.submitted=true;
      const deadline=Date.now()+90000;
      while(result.status==='running'){
        if(checks.get(id)!==check){await cancelRemote(check);return}
        if(Date.now()>=deadline){await cancelRemote(check);throw Error('模型响应超时。')}
        await new Promise(resolve=>setTimeout(resolve,500));
        if(checks.get(id)===check)result=await cliApi(path,'GET',null,check.pair);
      }
      if(result.status!=='done')throw Error(result.error||'CLI 调用失败。');
      if(result.output?.reply!==challenge)throw Error('响应内容未通过校验。');
      check.state='ok';check.detail='上次验证 '+new Date().toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'});
    }catch(error){
      if(checks.get(id)!==check)return;
      check.state='failed';check.detail=hint(error,cliTools[id]);
      if(error.connectionLost&&cliPair===check.pair){
        cliHost=null;paintCliConnection();
        const note=$('#agentConnectionNote');if(note)note.textContent=error.message;
      }
    }finally{paint()}
  }
  async function scan(root,candidate,manual=false){
    if(root.dataset.scanning==='true')return;
    const note=root.querySelector('#agentConnectionNote');
    root.dataset.scanning='true';note.textContent='';paint();
    try{
      const host=await inspectCliHost(candidate);
      if(host&&manual){
        const code=root.querySelector('[name=pairCode]');if(code)code.value='';
        root.querySelector('#pairPanel').open=!host.plannerVersion;
      }
    }catch(error){
      note.textContent=error.message;
      if(!cliHost)root.querySelector('#pairPanel').open=true;
    }
    finally{delete root.dataset.scanning;paint()}
  }
  window.addEventListener('relay:cli-status',paint);
  return function(){
    const rows=Object.entries(cliTools).map(([id,tool])=>
      '<li data-agent-tool="'+id+'"><div class="agentToolLine">'+roleBadge(cliBadge(id))+'<div class="agentIdentity"><b>'+tool.title+'</b><code>'+tool.command+'</code></div><span class="probeState" role="status"></span></div>'+
      '<div class="agentTestLine"><small class="probeDetail"></small><a class="fileLink" href="'+tool.docs+'" target="_blank" rel="noreferrer" hidden>安装说明</a><button type="button">测试连接</button></div></li>').join('');
    openDialog('Agent 库','<section id="agentLibrary"><div class="agentHost"><span class="agentPlug">'+I.plug+'</span><div class="agentIdentity"><b id="agentHostName" role="status"></b><small id="agentHostPath"></small></div><button type="button" id="agentScan"></button></div>'+
      '<h3>CLI 连接检测</h3><p class="probeHint">测试连接会向所选 CLI 的模型发送一条简短请求。</p><ul class="agentTools">'+rows+'</ul>'+
      '<p id="agentConnectionNote" role="status"></p>'+cliPairingMarkup(!!cliHost&&!cliHost.plannerVersion)+'</section>');
    const root=$('#agentLibrary'),details=root.querySelector('#pairPanel');
    root.querySelector('#agentScan').onclick=()=>{
      if(cliPair){scan(root,cliPair);return}
      details.open=true;details.querySelector('summary').focus();details.scrollIntoView({block:'nearest'});
    };
    root.querySelector('.agentTools').onclick=e=>{
      const button=e.target.closest('button');if(button&&!button.disabled)testConnection(button.closest('[data-agent-tool]').dataset.agentTool);
    };
    bindCliPairing(root,candidate=>scan(root,candidate,true),message=>{root.querySelector('#agentConnectionNote').textContent=message});
    if(cliPair)scan(root,cliPair);else paint();
  };
})();
