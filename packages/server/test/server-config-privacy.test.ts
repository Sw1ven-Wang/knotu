import { DatabaseSync } from 'node:sqlite';
import { symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { Store } from '../src/store.js';
import { agent, api, app, directory, fixtureRoot, initArtifactRepo, linear, runStatus } from './server-fixture.js';
import { git } from './git-fixture.js';

const schemaTables=(db:DatabaseSync)=>db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()
  .map(row=>String(row.name));
const dump=(db:DatabaseSync)=>JSON.stringify(schemaTables(db).map(name=>db.prepare('SELECT * FROM "'+name+'"').all()));

test.skipIf(process.platform==='win32')('keeps outside configuration text off management responses and out of SQLite',async()=>{
  await initArtifactRepo();
  const local=join(directory,'GEMINI.md');
  await writeFile(local,'Baseline rule\n');
  git(directory,['add','GEMINI.md']);
  git(directory,['-c','user.name=Test','-c','user.email=test@localhost','commit','-m','rules']);
  const workflow=await api('workflows','POST',{graph:linear('Config review',agent('a','codex',{permission:'read-only'}))},201);
  const first=await api('workflows/'+workflow.id+'/runs','POST',{},201);
  await runStatus(first.id,'done');

  const target=join(fixtureRoot,'harmless-config-marker.md');
  const marker='outside test marker for configuration privacy';
  await writeFile(target,marker);
  await symlink(target,join(directory,'AGENTS.md'));
  await writeFile(local,'Updated rule\npassword="sample-secret-value"\n');
  const path='workflows/'+workflow.id;
  const review=(await api(path+'/preflight','POST',{})).projectConfig;
  expect(review.requiresDecision).toBe(true);
  expect(JSON.stringify(review)).not.toContain(marker);
  const preview=(name:string)=>api('config-preview?'+new URLSearchParams({path:name,revision:review.revision}));
  expect(await preview('AGENTS.md')).toEqual({});
  expect(await preview('GEMINI.md')).toEqual({before:'Baseline rule\n',after:'Updated rule\npassword=[已隐藏]\n'});

  const run=await api(path+'/runs','POST',{projectConfigRevision:review.revision,projectConfigMode:'restricted'},201);
  await runStatus(run.id,'done');
  expect(dump(app.store.db)).not.toContain(marker);
  await writeFile(target,marker+' (changed)');
  const changed=(await api(path+'/preflight','POST',{})).projectConfig;
  expect(changed.revision).not.toBe(review.revision);
  expect(changed.requiresDecision).toBe(true);
});

test('removes old snapshot text from persisted data while retaining the configuration digest',()=>{
  const file=join(fixtureRoot,'legacy.sqlite');
  const legacy=new Store(file);
  const marker='legacy fixture content';
  const entry=['AGENTS.md','link','fixture-digest',{kind:'external',text:marker}];
  const value=JSON.stringify({scope:'descendant-instructions-v1',entries:[entry]});
  legacy.db.prepare("INSERT INTO workspace_settings VALUES('trustedProjectConfig',?)").run(value);
  for(const field of ['expected_ref','last_error']){
    if(legacy.db.prepare('PRAGMA table_info(publication_intents)').all().some(row=>row.name===field))
      legacy.db.exec('ALTER TABLE publication_intents DROP COLUMN '+field);
  }
  legacy.db.exec('PRAGMA user_version=40');
  legacy.db.close();
  const upgraded=new Store(file);
  try{
    const snapshot=upgraded.db.prepare("SELECT value FROM workspace_settings WHERE key='trustedProjectConfig'").get();
    expect(JSON.parse(String(snapshot?.value)).entries).toEqual([['AGENTS.md','link','fixture-digest',{kind:'external'}]]);
    expect(dump(upgraded.db)).not.toContain(marker);
  } finally{upgraded.db.close();}
});

test('allows restricted read-only work after a cleaned writer while a rescan is incomplete',async()=>{
  const writer=await api('workflows','POST',{graph:linear('Completed writer',
    agent('write','codex',{permission:'read-only'}))},201);
  const started=await api('workflows/'+writer.id+'/runs','POST',{},201);
  await runStatus(started.id,'done');
  const [dispatch]=app.store.dispatches(started.id);
  const baseline=await app.store.projectConfigSnapshot();
  app.store.db.prepare('INSERT INTO project_config_write_windows VALUES(?,?,?)').run(dispatch.id,baseline,app.store.timestamp());
  const original=app.store.projectConfigSnapshot;
  app.store.projectConfigSnapshot=async()=>JSON.stringify({entries:[],incomplete:true,issue:'后代指令扫描超过目录预算（fixture）。'});
  try{
    const workflow=await api('workflows','POST',{graph:linear('Read only',agent('a','codex',{permission:'read-only'}))},201);
    const path='workflows/'+workflow.id;
    const pending=(await api(path+'/preflight','POST',{})).projectConfig;
    expect(pending).toMatchObject({reconciliationPending:true,incomplete:true,
      issue:'后代指令扫描超过目录预算（fixture）。'});
    await api(path+'/runs','POST',{projectConfigRevision:pending.revision,projectConfigMode:'trust'},409);
    const run=await api(path+'/runs','POST',{projectConfigRevision:pending.revision,projectConfigMode:'restricted'},201);
    await runStatus(run.id,'done');

    const writable=await api('workflows','POST',{graph:linear('Write',agent('a','codex',{permission:'workspace-write'}))},201);
    await api('workflows/'+writable.id+'/runs','POST',{projectConfigRevision:pending.revision,projectConfigMode:'restricted'},409);
    app.store.projectConfigSnapshot=original;
    const refreshed=(await api(path+'/preflight?refresh=1','POST',{})).projectConfig;
    expect(refreshed).toMatchObject({incomplete:false,reconciliationPending:false});
    expect(app.store.db.prepare('SELECT count(*) AS n FROM project_config_write_windows').get()?.n).toBe(0);
  }finally{app.store.projectConfigSnapshot=original;}
});
