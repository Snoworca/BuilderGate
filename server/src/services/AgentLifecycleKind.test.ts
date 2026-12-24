// FR-TGS-002 AC-3: the kind that open_agent registers is the program its command starts, not the first word of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMcpAgentLifecycleService } from './AgentLifecycleService.js';

test('FR-TGS-002 AC-3: a tab opened with a longer command is registered as its agent, so that nothing before it is taken for one', async () => {
  const kindOf = async (command: string, input: Record<string, unknown> = {}) => {
    let kind: unknown;
    const service = createMcpAgentLifecycleService({
      profiles: { getProfile: async () => ({ id: 'p', displayName: 'P', command, args: [], mcpClientConfigMode: 'manual' }) },
      workspace: { addTabWithLaunchContext: async (context: Record<string, unknown>) => { kind = context.agentKind; } },
    } as never) as { openAgent: (request: unknown) => Promise<unknown> };
    await service.openAgent({ profileId: 'p', leaderSessionKey: 'lead', ...input });
    return kind;
  };
  assert.deepEqual([
    await kindOf('claude'), await kindOf('sleep 25; NAME=op1 /x/claude'), await kindOf('npx -y reviewer'), await kindOf('codex', { command: 'cd x && claude' }), await kindOf('sleep 1; claude', { agentKind: 'mine' }), await kindOf('bash'),
  ], ['claude', 'claude', 'reviewer', 'claude', 'mine', 'bash']);
});
