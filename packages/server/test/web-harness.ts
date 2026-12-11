import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, expect, vi } from 'vitest';

const webRoot=new URL('../../../apps/web/',import.meta.url);
const origin='http://127.0.0.1:4400';
const scripts=new Map<string,Script>();
const html=readFileSync(new URL('index.html',webRoot),'utf8');
const windows=new Set<JSDOM>();
export type WebRequest={ method:string; path:string; body?:unknown };
type Handler=(request:WebRequest)=>unknown;

afterEach(()=>{
  for(const dom of windows)dom.window.close();
  windows.clear();
});

const step=(id:string)=>({id,type:'agent',name:id,cli:'codex',x:215,y:120,prompt:'读一个文件',
  permission:'read-only',inputs:[],fields:[{name:'result',type:'string'}]});
export function webGraph(uid='a'){
  return {uid,name:'工作流 '+uid,goal:'初始目标',material:'',limit:20,dispatch:'pipeline',
    nodes:[{id:'start',type:'start',name:'开始',x:16,y:140},step('worker'),{id:'end',type:'end',name:'结束',x:460,y:140}],
    edges:[{id:'to-worker',from:'start',to:'worker',op:'always'},{id:'to-end',from:'worker',to:'end',op:'always'}]};
}
export const webRun=(id='run-b',workflowId='b')=>({id,workflowId,revision:1,versionNumber:3,status:'done',
  active:[],waiting:[],records:[],outputs:[],interrupted:[],count:0,nodeProgress:[]});

export async function loadWeb({workflow='a',handle,claudeSandbox=true,storedOnboarding,stream=false}:{workflow?:string;handle?:Handler;
  claudeSandbox?:boolean;storedOnboarding?:string;stream?:boolean}={}){
  const errors:Error[]=[];
  const virtualConsole=new VirtualConsole();
  virtualConsole.on('jsdomError',error=>{ if(!error.message.includes('navigation'))errors.push(error); });
  const dom=new JSDOM(html,{url:origin,runScripts:'outside-only',pretendToBeVisual:true,virtualConsole});
  windows.add(dom);
  const window=dom.window, document=window.document, context=dom.getInternalVMContext();
  // jsdom's named Window access omits the canvas SVG element.
  for(const element of document.querySelectorAll('svg[id]')){
    if(!(element.id in window))Object.defineProperty(window,element.id,{value:element,configurable:true});
  }
  const requests:WebRequest[]=[];
  const connections:MockWebSocket[]=[];
  class MockWebSocket {
    onmessage?:(event:{data:string})=>void;
    onopen?:()=>void|Promise<void>;
    onclose?:(event?:{code:number})=>void;
    readyState=0;
    sent:Record<string,unknown>[]=[];
    open(){this.readyState=1;return this.onopen?.();}
    close(code=1000){this.readyState=3;this.onclose?.({code});}
    send(data:string){this.sent.push(JSON.parse(data));}
    constructor(){connections.push(this);}
    receive(message:unknown){this.onmessage?.({data:JSON.stringify(message)});}
  }
  const flow=webGraph(workflow);
  const status={workspace:'/fixture/project',gitWorkspace:true,enabledClis:['codex','claude'],
    ...(stream?{runStreamVersion:1}:{}),
    tools:{codex:true,claude:true,antigravity:false},
    capabilities:{codex:{resume:true},claude:{resume:true,sandbox:{available:claudeSandbox}}}};
  const base:Record<string,unknown>={
    '/api/status':status,'/api/workflows':[webGraph('a'),webGraph('b')].map(({uid:id,name})=>({id,name})),
    '/api/providers':[],['/api/workflows/'+workflow]:{id:workflow,versionId:'v-'+workflow,versionNumber:3,graph:flow},
    ['/api/workflows/'+workflow+'/runs']:[],['/api/workflows/'+workflow+'/planning']:null,
  };
  Object.assign(window,{
    structuredClone,TextDecoder,TextDecoderStream,TextEncoder,AbortSignal,WebSocket:MockWebSocket,
    CSS:{...window.CSS,escape:window.CSS?.escape??((value:string)=>Array.from(value,char=>'\\'+char.codePointAt(0)!.toString(16)+' ').join(''))},
    ResizeObserver:class{ observe(){} unobserve(){} disconnect(){} },
    matchMedia:(query:string)=>({media:query,matches:false,addEventListener(){},removeEventListener(){}}),
    fetch:async(input:string,init:RequestInit={})=>{
      const url=new URL(input,origin);
      const request={method:init.method??'GET',path:url.pathname+url.search,
        ...(typeof init.body==='string'?{body:JSON.parse(init.body)}:{})};
      requests.push(request);
      const custom=await handle?.(request);
      if(custom instanceof Response)return custom;
      if(custom!==undefined)return Response.json(custom);
      if(request.method==='GET'&&Object.hasOwn(base,request.path))return Response.json(base[request.path]);
      throw Error('没有配置请求夹具 '+request.method+' '+request.path);
    },
  });
  window.Element.prototype.scrollIntoView=()=>{};
  window.Element.prototype.animate=()=>({cancel(){},finished:Promise.resolve()}) as unknown as Animation;
  window.Element.prototype.getAnimations=()=>[];
  window.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  window.HTMLDialogElement.prototype.close=function(){this.open=false;this.dispatchEvent(new window.Event('close'));};
  window.localStorage.setItem('knotu.managementSession','test-session');
  if(storedOnboarding)window.localStorage.setItem('knotu.onboarding.v1.'+status.workspace,storedOnboarding);
  window.sessionStorage.setItem('knotu.selectedWorkflow',workflow);

  function evaluate<T=unknown>(source:string):T{return new Script(source).runInContext(context);}
  function loadScript(node:HTMLScriptElement){
    const url=new URL(node.src,origin);
    if(url.origin!==origin)throw Error('Unexpected external script '+url.href);
    const name=url.pathname.slice(1);
    let script=scripts.get(name);
    if(!script){
      script=new Script(readFileSync(new URL(name,webRoot),'utf8'),{filename:name});
      scripts.set(name,script);
    }
    script.runInContext(context);
  }
  const append=document.body.append.bind(document.body);
  document.body.append=(...nodes)=>{
    append(...nodes);
    for(const node of nodes)if(node instanceof window.HTMLScriptElement)queueMicrotask(()=>{
      try{loadScript(node);node.dispatchEvent(new window.Event('load'));}
      catch(error){errors.push(error as Error);node.dispatchEvent(new window.Event('error'));}
    });
  };
  for(const script of document.querySelectorAll('script'))loadScript(script);
  await vi.waitFor(()=>{
    if(errors.length)throw errors[0];
    const failure=document.querySelector('main > [role=alert]');
    expect(failure?.textContent).toBeUndefined();
    expect(connections).toHaveLength(1);
  },{interval:5,timeout:1000});

  const select=<T extends Element=HTMLElement>(query:string):T=>{
    const element=document.querySelector<T>(query);
    expect(element,query).not.toBeNull();
    return element!;
  };
  function input(query:string,value:string,event='change'){
    const element=select<HTMLInputElement|HTMLSelectElement>(query);
    element.value=value;
    element.dispatchEvent(new window.Event(event,{bubbles:true}));
  }
  return {window,document,evaluate,select,input,requests,socket:connections[0],connections};
}
