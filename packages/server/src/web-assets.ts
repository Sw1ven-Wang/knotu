import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const webManifestPath = fileURLToPath(new URL('../dist/web-manifest.json', import.meta.url));
const contentTypes: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8',
};

type WebAsset = { contents: Buffer; contentType: string };

export async function loadWebAssets(webRoot: string): Promise<ReadonlyMap<string, WebAsset>> {
  try {
    const manifest = JSON.parse(await readFile(webManifestPath, 'utf8')) as [string, string][];
    const assets = new Map<string, WebAsset>();
    for (const [name, digest] of manifest) {
      const contentType = contentTypes[extname(name)];
      if (!contentType || !/^[\w-]+(?:\/[\w-]+)*\.[\w]+$/.test(name)) throw Error('文件清单无效。');
      const path = join(webRoot, name);
      if (await realpath(path) !== path || !(await stat(path)).isFile()) throw Error('静态路径无效：' + name);
      const contents = await readFile(path);
      if (createHash('sha256').update(contents).digest('hex') !== digest) throw Error('文件与清单不符：' + name);
      assets.set('/' + name, { contents, contentType });
    }
    if (!assets.has('/index.html')) throw Error('文件清单缺少入口页。');
    return assets;
  } catch (error) {
    throw Error('无法加载 Weave 静态文件。请在可信安装目录运行 npm run build 后重试。', {cause:error});
  }
}
