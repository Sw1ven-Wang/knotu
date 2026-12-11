#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const {values}=parseArgs({options:{'state-dir':{type:'string'},'dry-run':{type:'boolean'}}});
const state=resolve(values['state-dir']??(process.platform==='win32'?
  join(process.env.LOCALAPPDATA??join(homedir(),'AppData','Local'),'Knotu'):join(homedir(),'.local','state','knotu')));
const temp=realpathSync.native(tmpdir());
const reader=mkdtempSync(join(temp,'knotu-state-audit-'));
const companions=['.token','.owner','.turns','.secrets','.work','-wal','-shm','-journal'];
const candidates=[], emptyUnattributed=[];
const entries=existsSync(state)?readdirSync(state,{withFileTypes:true}):[];
const paired=new Set(entries.flatMap(entry=>{
  const match=/^([a-f0-9]{64}\.sqlite)[.-]/.exec(entry.name);
  return match?[match[1]]:[];
}));
let scanned=0,unproven=0;
try{
  for(const entry of entries){
    if(!entry.isFile()||!/^[a-f0-9]{64}\.sqlite$/.test(entry.name))continue;
    scanned++;
    const path=join(state,entry.name);
    const size=lstatSync(path).size;
    if(size===0&&!paired.has(entry.name)){
      emptyUnattributed.push(path);continue;
    }
    if(size<4096||existsSync(path+'-wal')||existsSync(path+'-journal')){
      unproven++;continue;
    }
    let workspace;
    const copy=join(reader,entry.name);
    try{
      // Read a private copy so SQLite can never create sidecars in the real state directory.
      copyFileSync(path,copy);
      const db=new DatabaseSync(copy,{readOnly:true});
      try{
        for(const row of db.prepare("SELECT DISTINCT cwd FROM agent_sessions WHERE cwd IS NOT NULL").all()){
          const cwd=String(row.cwd);
          if(dirname(cwd)!==temp||!/^knotu-test-[A-Za-z0-9]{6}$/.test(basename(cwd))||existsSync(cwd))continue;
          const identity=process.platform==='win32'?cwd.toLowerCase():cwd;
          if(createHash('sha256').update(identity).digest('hex')+'.sqlite'===entry.name){workspace=cwd;break;}
        }
      }finally{db.close();}
    }catch{ /* An unreadable or unknown schema is not evidence. */ }
    if(workspace){
      const files=[path,...companions.map(suffix=>path+suffix).filter(file=>existsSync(file))];
      candidates.push({workspace,files});
    }else unproven++;
  }
}finally{rmSync(reader,{recursive:true,force:true});}
console.log(JSON.stringify({dryRun:true,state,scanned,unproven,candidates:candidates.length,files:candidates.flatMap(item=>item.files).length,examples:candidates.slice(0,10),
  emptyUnattributed:{count:emptyUnattributed.length,examples:emptyUnattributed.slice(0,10)}},null,2));
