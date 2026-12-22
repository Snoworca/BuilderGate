import test from 'node:test';
import assert from 'node:assert/strict';
import { createExternalApiCallRecord, type ExternalApiCallEntry } from './externalApiCallRecord.js';

test('OBS-MCP-002 AC-3: only the newest 1,000 calls are kept, newest first', () => {
  const record = createExternalApiCallRecord();
  assert.equal(record.list().length, 0);
  const entry = (n: number): ExternalApiCallEntry => ({ at: String(n), tokenId: 't', tokenName: 'ci', kind: 'list', status: 200, code: 'OK', sourceIp: '::1' });
  for (let n = 1; n <= 1_001; n += 1) record.add(entry(n));
  const kept = record.list();
  assert.equal(kept.length, 1_000);
  assert.equal(kept[0].at, '1001');
  assert.equal(kept[999].at, '2');
});
