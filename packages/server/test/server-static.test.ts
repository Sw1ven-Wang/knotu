import './state-setup.js';
import { cp, mkdir, readFile, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

afterEach(() => rm(root, {recursive:true, force:true, maxRetries:5, retryDelay:100}));

it('rejects the configured workspace or a descendant as the Web root', async () => {
  const nested = join(workspace, 'app');
  await mkdir(nested);
  for (const path of [workspace, nested]) {
    await expect(startServer({workspace, webRoot:path, port:0})).rejects.toThrow('必须位于工作区与隔离 worktree 之外');
  }
});

it('rejects build artifacts resolved into the configured workspace', async () => {
  await writeFile(join(workspace, 'weave-core.js'), '');
  await symlink(workspace, join(webRoot, 'vendor'), 'junction');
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

const installedWebRoot = fileURLToPath(new URL('../../../apps/web/', import.meta.url));

it('serves only built assets and keeps serving the verified bytes after startup', async () => {
  await cp(installedWebRoot, webRoot, {recursive:true});
  await writeFile(join(webRoot, 'extra.html'), '<h1>Unlisted preview</h1>');
  await writeFile(join(webRoot, 'brands', 'extra.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const app = await startServer({workspace, webRoot, database:':memory:', port:0});
  try {
    const page = await readFile(join(webRoot, 'index.html'), 'utf8');
    const initial = await fetch(app.url);
    expect(initial.status).toBe(200);
    expect(await initial.text()).toBe(page);
    const core = await fetch(app.url + 'vendor/weave-core.js', {method:'HEAD'});
    expect(core.status).toBe(200);
    expect(core.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(Number(core.headers.get('content-length'))).toBeGreaterThan(0);
    const bootstrap = await readFile(join(webRoot, 'bootstrap.js'), 'utf8');
    for (const [, script] of bootstrap.matchAll(/'([\w/-]+\.js)'/g)) {
      const asset = await fetch(app.url + script, {method:'HEAD'});
      expect(asset.status, script).toBe(200);
      expect(asset.headers.get('content-type'), script).toBe('text/javascript; charset=utf-8');
    }
    for (const name of ['extra.html', 'brands/extra.svg', 'package.json', 'vendor/web-manifest.json']) {
      expect((await fetch(app.url + name)).status, name).toBe(404);
    }
    await writeFile(join(webRoot, 'index.html'), '<h1>Edited after startup</h1>');
    expect(await (await fetch(app.url)).text()).toBe(page);
  } finally { await app.close(); }
});

it('rejects assets that differ from their build manifest on startup', async () => {
  await cp(installedWebRoot, webRoot, {recursive:true});
  await writeFile(join(webRoot, 'bootstrap.js'), '// changed since build');
  await expect(startServer({workspace, webRoot, database:':memory:', port:0}))
    .rejects.toThrow('请在可信安装目录运行 npm run build');
});

it('restricts scripts, embedding and connections to the expected Web policy', async () => {
  const app = await startServer({workspace, database:':memory:', port:0});
  try {
    const response = await fetch(app.url);
    expect(response.status).toBe(200);
    const policy = Object.fromEntries(response.headers.get('content-security-policy')!.split('; ').map(value => {
      const [directive, ...sources] = value.split(' ');
      return [directive, sources];
    }));
    expect(policy['script-src']).toEqual(["'self'"]);
    expect(policy['script-src-attr']).toEqual(["'none'"]);
    expect(policy['frame-ancestors']).toEqual(["'none'"]);
    const origin = new URL(app.url).origin;
    expect(policy['connect-src']).toEqual([origin, origin.replace('http:', 'ws:')]);

    expect(await response.text()).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    for (const file of ['index.html', 'editor.js', 'workspace.js', 'cli-workspace.js', 'scheduler.js']) {
      const source = await (await fetch(app.url + file)).text();
      expect(source, file).not.toMatch(/\son[a-z]+\s*=["']/i);
    }
  } finally { await app.close(); }
});
