import { closeSync, constants, fchmodSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { redactObservability } from './cli-environment.js';

export const runnerLogLimit=64*1024;

export class RunnerDiagnostics {
  private readonly decoder=new StringDecoder('utf8');
  private buffered='';
  constructor(private readonly file:string,private readonly secrets:string[]){}

  write(chunk:Buffer){
    this.buffered=(this.buffered+this.decoder.write(chunk)).slice(-runnerLogLimit);
    const safe=Buffer.from(redactObservability(this.buffered,this.secrets));
    const tail=safe.subarray(Math.max(0,safe.length-runnerLogLimit));
    try{
      if(process.platform==='win32'){
        const staged=this.file+'.'+randomUUID();
        writeFileSync(staged,tail,{mode:0o600,flag:'wx'});
        try{renameSync(staged,this.file);}
        finally{rmSync(staged,{force:true});}
        return;
      }
      const descriptor=openSync(this.file,constants.O_WRONLY|constants.O_CREAT|constants.O_TRUNC|constants.O_NOFOLLOW,0o600);
      try{
        fchmodSync(descriptor,0o600);
        writeFileSync(descriptor,tail);
      }finally{closeSync(descriptor);}
    }catch{/* Diagnostics must not interrupt protocol handling. */}
  }
}
