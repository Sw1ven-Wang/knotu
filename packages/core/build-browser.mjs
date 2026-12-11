import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';

const path = relative => fileURLToPath(new URL(relative, import.meta.url));
const bundle = await rolldown({ input: path('./dist/index.js'), platform: 'browser' });
try {
  await bundle.write({ file: path('../../apps/web/vendor/knotu-core.js'), format: 'iife', name: 'KnotuCore' });
} finally {
  await bundle.close();
}
