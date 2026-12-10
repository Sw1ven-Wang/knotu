import './state-setup.js';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { startServer } from '../src/server.js';
import { databasePath, Store } from '../src/store.js';

let root: string;
let workspace: string;
let webRoot: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'weave-static-'));
  workspace = join(root, 'workspace');
  webRoot = join(root, 'app');
  await Promise.all([mkdir(workspace), mkdir(webRoot)]);
});

afterEach(() => rm(root, {recursive:true, force:true}));

it('rejects the configured workspace or a descendant as the Web root', async () => {
  const nested = join(workspace, 'app');
  await mkdir(nested);
  for (const path of [workspace, nested]) {
    await expect(startServer({workspace, webRoot:path, port:0})).rejects.toThrow('必须位于工作区与隔离 worktree 之外');
  }
});

it.skipIf(process.platform === 'win32')('rejects build artifacts resolved into the configured workspace', async () => {
  const bundle = join(workspace, 'bundle.js');
  await writeFile(bundle, '');
  await mkdir(join(webRoot, 'vendor'));
  await symlink(bundle, join(webRoot, 'vendor', 'weave-core.js'));
  await expect(startServer({workspace, webRoot, port:0})).rejects.toThrow('必须位于工作区与隔离 worktree 之外');
});

it('rejects a Web root inside a different workspace’s managed isolation trees', async () => {
  const path = join(databasePath(join(root, 'other')) + '.work', 'runs', 'run', 'node', 'app');
  await mkdir(path, {recursive:true});
  await expect(startServer({workspace, webRoot:path, port:0})).rejects.toThrow('必须位于工作区与隔离 worktree 之外');
});

it('rejects a Web root inside a worktree registered outside the managed state directory', async () => {
  const database = join(root, 'test.sqlite');
  const store = new Store(database);
  try {
    store.db.prepare('INSERT INTO worktrees(path,run_id,base,persistent,branch) VALUES(?,?,?,?,?)')
      .run(webRoot, 'old-run', 'base', 0, '');
  } finally { store.db.close(); }
  await expect(startServer({workspace, database, webRoot, port:0})).rejects.toThrow('必须位于工作区与隔离 worktree 之外');
});
