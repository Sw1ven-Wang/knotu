// Visual assets are independent of the server's executable directory.
const cliArtwork = {
  codex: {
    logo: 'openai',
    color: 'neutral',
    docs: 'https://developers.openai.com/codex/cli/',
  },
  antigravity: {
    logo: 'antigravity-color',
    color: 'lilac',
    docs: 'https://antigravity.google/docs/cli/tutorial/',
  },
  claude: {
    logo: 'claude-color',
    color: 'peach',
    docs: 'https://code.claude.com/docs/en/quickstart',
  },
};
const legacyCliIdentity = {
  codex: ['Codex CLI', 'codex'],
  antigravity: ['Antigravity CLI', 'agy'],
  claude: ['Claude Code', 'claude'],
};
function currentCliHost() {
  return typeof cliHost === 'undefined' ? webState.status : cliHost;
}
function cliDescriptors(host = currentCliHost()) {
  if (Array.isArray(host?.cliDirectory)) {
    return [...host.cliDirectory].sort(
      (first, second) => cliDisplayOrder(first.id) - cliDisplayOrder(second.id),
    );
  }
  return Object.entries(legacyCliIdentity).map(([id, [label, command]]) => {
    const capabilities = host?.capabilities?.[id];
    const noShell = id === 'claude';
    const write = capabilities?.sandbox?.available !== false;
    return {
      id,
      label,
      command,
      enabled: host?.enabledClis?.includes(id) ?? false,
      available: Boolean(host?.tools?.[id]),
      defaultPermission: write ? 'workspace-write' : 'workspace-write-no-shell',
      providerKind: WeaveCore.CLI_CATALOG?.[id]?.providerKind,
      capabilities,
      permissions: [
        { id: 'read-only', available: true },
        {
          id: 'workspace-write',
          available: write,
          reason: capabilities?.sandbox?.reason,
        },
        ...(noShell
          ? [{ id: 'workspace-write-no-shell', available: true }]
          : []),
        { id: 'full', available: true },
      ],
    };
  });
}
function cliDisplayOrder(id) {
  const index = Object.keys(cliArtwork).indexOf(id);
  return index < 0 ? Number.MAX_SAFE_INTEGER : index;
}
function cliDescriptor(id, host = currentCliHost()) {
  return cliDescriptors(host).find((entry) => entry.id === id);
}
function cliTile(entry) {
  return {
    color: 'neutral',
    icon: 'workflow',
    ...cliArtwork[entry.id],
    ...entry,
    title: entry.label,
  };
}
let cliTools = Object.create(null);
function updateCliDirectory(host = currentCliHost()) {
  cliTools = Object.assign(
    Object.create(null),
    Object.fromEntries(
      cliDescriptors(host).map((entry) => [entry.id, cliTile(entry)]),
    ),
  );
}
updateCliDirectory();
