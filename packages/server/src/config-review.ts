import { configChanges, configEntries, configEntryIdentity, configRevision, configSnapshotIncomplete, configSnapshotIssue, hasProjectConfigScope, legacyProjectConfigIssue, restrictedProjectConfig } from './project-config.js';
import { HttpError } from './store.js';
import type { Store } from './store.js';

export function recordConfigChanges(store:Store,runId:string,before:string|null,after:string|null){
  if(before===after)return;
  const save=store.db.prepare(`INSERT INTO project_config_changes(path,run_id,before_json,after_json) VALUES(?,?,?,?)
    ON CONFLICT(path) DO UPDATE SET run_id=excluded.run_id,after_json=excluded.after_json
    WHERE project_config_changes.after_json<>excluded.after_json`);
  const persist=()=>{
    const changed:string[]=[];
    for(const item of configChanges(before,after)){
      if(!item.to&&configSnapshotIncomplete(after))continue;
      const original=store.db.prepare('SELECT before_json FROM project_config_changes WHERE path=?').get(item.path);
      if(original&&configEntryIdentity(JSON.parse(String(original.before_json)))===configEntryIdentity(item.to)){
        store.db.prepare('DELETE FROM project_config_changes WHERE path=?').run(item.path);
        changed.push(item.path);
      }else if(save.run(item.path,runId,JSON.stringify(item.from),JSON.stringify(item.to)).changes)changed.push(item.path);
    }
    store.db.prepare('DELETE FROM project_config_changes WHERE before_json=after_json').run();
    if(changed.length)store.log(runId,[{title:'运行期间项目配置变更',output:changed.join('\n')}]);
  };
  if(store.db.isTransaction)persist();
  else store.transaction(persist);
}

export function openConfigWrite(store:Store,dispatchId:string,before:string|null){
  if(configWriteWindows(store).length)
    throw new HttpError(409,'上次共享写入的配置尚未对账。请检查配置后再继续写入。');
  if(configSnapshotIncomplete(before))
    throw new HttpError(409,'无法为共享写入建立完整的配置快照。请缩小项目配置后重试，或使用独立工作区。');
  store.db.prepare('INSERT INTO project_config_write_windows VALUES(?,?,?)')
    .run(dispatchId,before,store.timestamp());
}

export function configWriteWindows(store:Store){
  return store.db.prepare(`SELECT w.dispatch_id,w.before_snapshot,d.run_id,d.process_clean,d.cleanup_error
    FROM project_config_write_windows w JOIN dispatches d ON d.id=w.dispatch_id ORDER BY w.rowid`)
    .all() as {dispatch_id:string;before_snapshot:string|null;run_id:string;process_clean:number;cleanup_error:string|null}[];
}

export async function reconcileConfigWrites(store:Store,dispatchId?:string){
  for(const window of configWriteWindows(store)){
    if(dispatchId&&window.dispatch_id!==dispatchId||window.process_clean!==1||window.cleanup_error)continue;
    const after=await store.projectConfigSnapshot();
    if(configSnapshotIncomplete(after))continue;
    store.transaction(()=>{
      if(!store.db.prepare('SELECT 1 FROM project_config_write_windows WHERE dispatch_id=?').get(window.dispatch_id))return;
      recordConfigChanges(store,window.run_id,window.before_snapshot,after);
      store.db.prepare('DELETE FROM project_config_write_windows WHERE dispatch_id=?').run(window.dispatch_id);
    });
  }
}

export function assertConfigRecovery(store:Store,active:ReadonlyMap<string,unknown>){
  if(configWriteWindows(store).some(window=>!active.has(window.dispatch_id)&&(window.process_clean!==1||window.cleanup_error)))
    throw new HttpError(409,'共享工作区存在尚未对账的配置写入。请先确认残留进程已结束。');
}

export async function configLaunchReview(store:Store,active:ReadonlyMap<string,unknown>){
  assertConfigRecovery(store,active);
  const live=()=>configWriteWindows(store).find(window=>active.has(window.dispatch_id));
  const disk=live()?null:await store.projectConfigSnapshot();
  assertConfigRecovery(store,active);
  // A shared writer can reserve its window while disk I/O yields.
  const window=live();
  if(!window&&!configSnapshotIncomplete(disk)){
    for(const orphan of configWriteWindows(store))await reconcileConfigWrites(store,orphan.dispatch_id);
  }
  const current=live();
  const snapshot=current?current.before_snapshot:disk;
  const reconciliationPending=!current&&configWriteWindows(store).length>0;
  const review=configReview(store,undefined,snapshot);
  return {snapshot,review:{...review,inFlight:Boolean(current),reconciliationPending,
    incomplete:review.incomplete||reconciliationPending,
    requiresDecision:review.requiresDecision||reconciliationPending}};
}

export function pendingConfigChanges(store:Store,snapshot:string|null){
  const entries=configEntries(snapshot);
  return store.db.prepare('SELECT * FROM project_config_changes ORDER BY path').all().flatMap(row=>{
    const path=String(row.path),to=entries.get(path)??null;
    if(configEntryIdentity(to)!==configEntryIdentity(JSON.parse(String(row.after_json))))return [];
    const from=JSON.parse(String(row.before_json));
    return [{path,runId:row.run_id,from,to,change:from?to?'modified':'removed':'added'}];
  });
}

export function configReview(store:Store,previous:string|null|undefined,snapshot:string|null){
  const pending=pendingConfigChanges(store,snapshot);
  const saved=store.db.prepare("SELECT value FROM workspace_settings WHERE key='trustedProjectConfig'").get()?.value;
  const changes=new Map(configChanges(previous??(typeof saved==='string'?saved:snapshot),snapshot).map(item=>[item.path,item]));
  for(const item of pending)changes.set(item.path,item);
  const reference=previous??(typeof saved==='string'?saved:null);
  const legacy=reference&&reference!==restrictedProjectConfig&&!hasProjectConfigScope(reference);
  const revision=configRevision(snapshot),issue=configSnapshotIssue(snapshot)??(legacy?legacyProjectConfigIssue:undefined);
  const confirmed=Boolean(store.db.prepare('SELECT 1 FROM project_config_confirmations WHERE workspace=? AND revision=?')
    .get(store.projectConfigWorkspace,revision));
  return {changes:[...changes.values()],pending:pending.length,issue,revision,confirmed,incomplete:configSnapshotIncomplete(snapshot),
    requiresDecision:Boolean((pending.length||issue)&&!confirmed)};
}

export function confirmConfigChanges(store:Store,snapshot:string,explicit=false){
  if(explicit) store.db.prepare('INSERT OR IGNORE INTO project_config_confirmations VALUES(?,?,?)')
    .run(store.projectConfigWorkspace,configRevision(snapshot),store.timestamp());
  const remove=store.db.prepare('DELETE FROM project_config_changes WHERE path=?');
  for(const {path} of pendingConfigChanges(store,snapshot))remove.run(path);
  store.db.prepare("INSERT OR REPLACE INTO workspace_settings(key,value) VALUES('trustedProjectConfig',?)").run(snapshot);
}
