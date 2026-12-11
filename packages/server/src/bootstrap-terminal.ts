import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';

export function watchBootstrapTerminal(input:Readable&{isTTY?:boolean}, print:(line:string)=>void, issue:()=>string){
  if(!input.isTTY){
    print('没有交互式终端。需要新引导链接时，请重启 Knotu。');
    return ()=>{};
  }
  const reader=createInterface({input,terminal:false});
  reader.on('line',line=>{if(line==='')print(issue());});
  print('需要新引导链接时，在此终端按回车。');
  return ()=>reader.close();
}
