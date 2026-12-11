import { expect, test } from 'vitest';
import { cliEnvironment } from '../src/cli-environment.js';

test('passes ordinary developer and cloud configuration without parent session channels', () => {
  const ordinary = {
    SSH_AUTH_SOCK:'/tmp/ssh', DBUS_SESSION_BUS_ADDRESS:'unix:path=/tmp/bus',
    CLAUDE_CODE_USE_BEDROCK:'1', CLAUDE_CODE_USE_VERTEX:'1', VIRTUAL_ENV:'/venv', AWS_PROFILE:'knotu', CLAUDE_CODE_OAUTH_TOKEN:'native-login',
  };
  const excluded = Object.fromEntries([
    'ORCA_AGENT_SESSION_ID','ORCA_TERMINAL_HANDLE','CLAUDECODE','CLAUDE_PID',
    'CLAUDE_CODE_SESSION_ID','CLAUDE_CODE_MESSAGING_TOKEN','CLAUDE_CODE_CHILD_SESSION',
    'CLAUDE_CODE_ENTRYPOINT','CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS','CLAUDE_CODE_SESSION_ATTENDED',
    'CLAUDE_CODE_EXECPATH','CLAUDE_CODE_PLUGIN_DIRS','CLAUDE_CODE_SSE_PORT','ENABLE_IDE_INTEGRATION','CLAUDE_EFFORT','AI_AGENT','CODEX_THREAD_ID','CODEX_INTERNAL_SESSION_ID',
    'KNOTU_SERVER_TOKEN','KNOTU_TOKEN',
  ].map(key=>[key,'parent']));
  expect(cliEnvironment({...ordinary,...excluded},{...excluded,KNOTU_PROVIDER_API_KEY:'configured'}))
    .toEqual({...ordinary,KNOTU_PROVIDER_API_KEY:'configured'});
  expect(cliEnvironment(ordinary,{CLAUDE_CODE_OAUTH_TOKEN:undefined})).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
  expect(cliEnvironment({ANTHROPIC_API_KEY:'ambient'},{ANTHROPIC_API_KEY:undefined})).toEqual({});
});
