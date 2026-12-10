export const CLI_CATALOG = {
  codex: { providerKind: 'openai', noShell: false, sandboxedWrite: false },
  claude: { providerKind: 'anthropic', noShell: true, sandboxedWrite: true },
  antigravity: { providerKind: undefined, noShell: false, sandboxedWrite: false },
} as const;

export type Cli = keyof typeof CLI_CATALOG;
export const CLI_IDS = Object.keys(CLI_CATALOG) as Cli[];
export const isCli = (value: unknown): value is Cli => typeof value === 'string' && Object.hasOwn(CLI_CATALOG, value);
