// OBS-SBOARD-001 AC-2: the hourly numbers of what is typed for reports, over REST.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { createLeadInputRoutes } from './leadInputRoutes.js';

async function ask(port: ReturnType<Parameters<typeof createLeadInputRoutes>[0]>, query = ''): Promise<string> {
  const server = express().use('/d', createLeadInputRoutes(() => port)).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/d/lead-input${query}`);
    const body = await response.json() as { rows?: unknown[]; error?: { code: string } };
    return `${response.status} ${body.error?.code ?? body.rows?.length}`;
  } finally {
    server.close();
  }
}

test('OBS-SBOARD-001 AC-2 answers the asked hours, 24 by default, and refuses any other value', async () => {
  const asked: number[] = [];
  const sums = { count: 0, typedChars: 0, sourceChars: 0 };
  const port = { leadInput: (hours: number) => { asked.push(hours); return { rows: [], totals: { raw: sums, notice: sums, batched: sums } }; } };
  assert.equal([await ask(port), await ask(port, '?hours=1'), await ask(port, '?hours=720')].join(), '200 0,200 0,200 0');
  assert.equal(asked.join(), '24,1,720');
  for (const query of ['?hours=0', '?hours=721', '?hours=1.5', '?hours=x', '?hours=', '?hours=1&hours=2']) assert.equal(await ask(port, query), '400 SESSION_META_INVALID');
  assert.equal(await ask('SESSION_BOARD_UNAVAILABLE'), '503 SESSION_BOARD_UNAVAILABLE');
});

test('FR-SBOARD-024 AC-3 while the board is switched off it answers SESSION_BOARD_DISABLED', async () => {
  assert.equal(await ask('SESSION_BOARD_DISABLED'), '503 SESSION_BOARD_DISABLED');
});
