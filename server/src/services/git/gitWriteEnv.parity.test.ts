// SEC-GIT-002 AC-4: a git write gets the environment a terminal session gets.
// The rule is a copy (importing SessionManager would load the whole server); this keeps the two equal.
// Run: cwd=server/, npx tsx --test src/services/git/gitWriteEnv.parity.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { stripHostAgentIdentity, stripServerRuntimeEnv } from '../SessionManager.js';
import { terminalLikeEnv } from './gitWriteEnv.js';

// @req SEC-GIT-002 AC-4
test('SEC-GIT-002 AC-4: the write environment leaves out exactly what a terminal session leaves out', () => {
  const source = {
    ...process.env,
    CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'host', CLAUDE_PID: '1', CLAUDE_EFFORT: 'x', AI_AGENT: 'agent',
    CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1', MY_CLAUDE_CODE_SETTING: 'keep', NODE_ENV: 'production', PORT: '2002', node_env: 'x',
    BUILDERGATE_SHUTDOWN_TOKEN: 'x', BUILDERGATE_PASSWORD: 'keep',
  };
  const terminal = stripServerRuntimeEnv(stripHostAgentIdentity(source));
  assert.ok(Object.keys(source).length > Object.keys(terminal).length, 'the sample really carries names both rules remove');
  assert.deepEqual(terminalLikeEnv(source), terminal);
});
