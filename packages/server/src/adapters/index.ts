import { codex } from './codex.js';
import { claude } from './claude.js';
import { antigravity } from './antigravity.js';
import type { AdapterRegistry } from './types.js';

export const adapters: AdapterRegistry = { codex, claude, antigravity };
