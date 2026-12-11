import type { DatabaseSync } from 'node:sqlite';

function stripEntryText(entry:unknown){
  if(!Array.isArray(entry)||!entry[3]||typeof entry[3]!=='object')return false;
  if(!Object.hasOwn(entry[3],'text'))return false;
  delete entry[3].text;
  if(Object.keys(entry[3]).length===0)entry.pop();
  return true;
}

function withoutText(value:string,singleEntry:boolean){
  const prefix=value.startsWith('!trusted:')?'!trusted:':'';
  if(value==='!restricted')return value;
  const raw=JSON.parse(value.slice(prefix.length));
  const entries=singleEntry?[raw]:Array.isArray(raw)?raw:raw?.entries??[];
  let changed=false;
  for(const entry of entries)if(stripEntryText(entry))changed=true;
  return changed?prefix+JSON.stringify(raw):value;
}

export function removeConfigSnapshotText(db:DatabaseSync){
  const snapshots=[
    ['runs','project_config'],['workflow_versions','project_config'],
    ['project_config_write_windows','before_snapshot'],['session_config_decisions','snapshot'],
    ['workspace_settings','value'," AND key='trustedProjectConfig'"],
    ['project_config_changes','before_json','',true],['project_config_changes','after_json','',true],
  ] as const;
  let changed=false;
  for(const [table,column,filter='',singleEntry=false] of snapshots){
    const rows=db.prepare(`SELECT rowid AS row, ${column} AS value FROM ${table} WHERE
      instr(${column}, '"text"')>0${filter} AND rowid>? ORDER BY rowid LIMIT 100`);
    const update=db.prepare(`UPDATE ${table} SET ${column}=? WHERE rowid=?`);
    let last=0;
    for(;;){
      const batch=rows.all(last);
      if(!batch.length)break;
      for(const row of batch){
        last=Number(row.row);
        if(typeof row.value!=='string')continue;
        const cleaned=withoutText(row.value,singleEntry);
        if(cleaned===row.value)continue;
        update.run(cleaned,last);
        changed=true;
      }
    }
  }
  return changed;
}
