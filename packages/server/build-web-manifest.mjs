import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

// Review changes to this list alongside any new public Web asset.
const assets = [
  'index.html', 'bootstrap.js',
  'vendor/knotu-core.js',
  'agent-connections.js', 'agent-editor.js', 'agents.js', 'blueprints.js', 'cli-catalog.js', 'cli-design.js',
  'cli-workspace.js', 'contracts.js', 'editor.js', 'expressions.js', 'field-map-canvas.js',
  'field-map-editor.js', 'field-map.js', 'field-search.js', 'guided-editor.js', 'handoff.js',
  'history.js', 'icons.js', 'onboarding.js', 'planner-cards.js', 'planner-chat.js', 'protocol.js',
  'providers.js', 'run-stream.js', 'run.js', 'scheduler.js', 'sessions.js', 'workspace.js',
  'cli-workspace.css', 'environment.css', 'field-map.css', 'history.css', 'planner.css',
  'protocol.css', 'sessions.css', 'studio.css', 'theme.css',
  'brands/antigravity-color.svg', 'brands/claude-color.svg', 'brands/codex-color.svg',
  'brands/deepseek-color.svg', 'brands/gemini-color.svg', 'brands/grok.svg',
  'brands/meta-color.svg', 'brands/mistral-color.svg', 'brands/openai.svg', 'brands/qwen-color.svg',
  'Lucide.txt', 'brands/NOTICE.txt',
];
const webRoot = new URL('../../apps/web/', import.meta.url);
const manifest = await Promise.all(assets.map(async path => [
  path,
  createHash('sha256').update(await readFile(new URL(path, webRoot))).digest('hex'),
]));
await writeFile(new URL('./dist/web-manifest.json', import.meta.url), JSON.stringify(manifest) + '\n');
