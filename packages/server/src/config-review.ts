import { configChanges, configEntries, configRevision, configSnapshotIssue } from './project-config.js';
import type { Store } from './store.js';

export function recordConfigChanges(store:Store,runId:string,before:string|null,after:string|null){
  if(before===after)return;
  const save=store.db.prepare(`INSERT INTO project_config_changes(path,run_id,before_json,after_json) VALUES(?,?,?,?)
    ON CONFLICT(path) DO UPDATE SET run_id=excluded.run_id,after_json=excluded.after_json
    WHERE project_config_changes.after_json<>excluded.after_json`);
  store.transaction(()=>{
    const changed:string[]=[];
    for(const item of configChanges(before,after)){
      if(!item.to&&configSnapshotIssue(after))continue;
      if(save.run(item.path,runId,JSON.stringify(item.from),JSON.stringify(item.to)).changes)changed.push(item.path);
    }
    store.db.prepare('DELETE FROM project_config_changes WHERE before_json=after_json').run();
    if(changed.length)store.log(runId,[{title:'运行期间项目配置变更',output:changed.join('\n')}]);
  });
}

export function pendingConfigChanges(store:Store,snapshot:string|null){
  const entries=configEntries(snapshot);
  return store.db.prepare('SELECT * FROM project_config_changes ORDER BY path').all().flatMap(row=>{
    const path=String(row.path),entry=JSON.stringify(entries.get(path)??null);
    if(entry!==row.after_json)return [];
    const from=JSON.parse(String(row.before_json)),to=JSON.parse(entry);
    return [{path,runId:row.run_id,from,to,change:from?to?'modified':'removed':'added'}];
  });
}

export function configReview(store:Store,previous?:string|null){
  const snapshot=store.projectConfigSnapshot();
  const pending=pendingConfigChanges(store,snapshot);
  const saved=store.db.prepare("SELECT value FROM workspace_settings WHERE key='trustedProjectConfig'").get()?.value;
  const changes=new Map(configChanges(previous??(typeof saved==='string'?saved:snapshot),snapshot).map(item=>[item.path,item]));
  for(const item of pending)if(!changes.has(item.path))changes.set(item.path,item);
  return {changes:[...changes.values()],pending:pending.length,issue:configSnapshotIssue(snapshot),revision:configRevision(snapshot)};
}

export function confirmConfigChanges(store:Store,snapshot:string){
  const remove=store.db.prepare('DELETE FROM project_config_changes WHERE path=?');
  for(const {path} of pendingConfigChanges(store,snapshot))remove.run(path);
  store.db.prepare("INSERT OR REPLACE INTO workspace_settings(key,value) VALUES('trustedProjectConfig',?)").run(snapshot);
}
