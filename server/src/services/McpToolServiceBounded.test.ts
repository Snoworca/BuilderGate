// REL-BGSTAB-051 AC-4: MCP history kept in memory has a bounded recent size.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMcpListenerController, createMcpToolService, MCP_HISTORY_LIMIT, rememberBounded, pushBounded } from './McpToolService.js';

test('REL-BGSTAB-051 AC-4: validation results keep only the most recent entries', () => {
  const service = createMcpToolService() as { recordValidationResult: (r: unknown) => unknown; getVerificationCoverage: () => { validations: Array<{ scenario: string }> } };
  for (let i = 0; i < MCP_HISTORY_LIMIT + 300; i += 1) service.recordValidationResult({ scenario: `s${i}`, status: 'covered' });
  const validations = service.getVerificationCoverage().validations;
  assert.equal(validations.length, MCP_HISTORY_LIMIT);
  assert.equal(validations.at(-1)?.scenario, `s${MCP_HISTORY_LIMIT + 299}`);
});

test('REL-BGSTAB-051 AC-4: the bounded helpers drop the oldest entries', () => {
  const list: number[] = [];
  for (let i = 0; i < 1000; i += 1) pushBounded(list, i, 256);
  assert.equal(list.length, 256);
  assert.deepEqual([list[0], list.at(-1)], [744, 999]);
  const map = new Map<string, number>();
  for (let i = 0; i < 1000; i += 1) rememberBounded(map, `a${i}`, i, 256);
  assert.equal(map.size, 256);
  assert.equal(map.has('a743'), false);
  assert.equal(map.get('a999'), 999);
});

// @req SEC-BGSTAB-002 AC-5
test('SEC-BGSTAB-002 AC-5: a listener turned on again while the old one still closes serves', async () => {
  let closed = () => {};
  const controller = createMcpListenerController({
    current: { bindHost: '127.0.0.1', port: 3333, generation: 1 },
    bindListener: async () => ({}),
    closeListener: () => new Promise<void>((resolve) => { closed = resolve; }),
  } as never) as Record<'start' | 'stop' | 'rebind', (request?: unknown) => Promise<unknown>> & { getStatus(): { listenerStatus: string } };
  await controller.start({});
  const stopping = controller.stop();
  assert.equal(controller.getStatus().listenerStatus, 'stopped', 'refuses at once');
  await controller.rebind({ candidate: { bindHost: '127.0.0.1', port: 3333, generation: 1, enabled: true } });
  assert.equal(controller.getStatus().listenerStatus, 'listening');
  closed();
  await stopping;
  assert.equal(controller.getStatus().listenerStatus, 'listening');
});
