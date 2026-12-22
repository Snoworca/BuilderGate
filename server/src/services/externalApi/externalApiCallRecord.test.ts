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

test('OBS-MCP-002 AC-4: refusals of one token for one reason are one row with a count and the last time, whatever the path or the order', () => {
  const record = createExternalApiCallRecord();
  const add = (at: number, tokenId: string, code: string, over: Partial<ExternalApiCallEntry> = {}) => record.add({
    at: String(at), tokenId, tokenName: tokenId, kind: 'list', status: code === 'OK' ? 200 : 401, code, sourceIp: '::1', ...over,
  });
  const rows = () => record.list().map((row) => [row.at, row.tokenId, row.code, row.count].join(' '));
  add(1, 'good', 'OK');
  const kinds = ['list', 'status', 'output'] as const;
  for (let n = 2; n < 3_002; n += 1) add(n, 'bad', n % 2 ? 'TOKEN_REVOKED' : 'RATE_LIMITED', { kind: kinds[n % 3] });
  assert.equal(rows().join(), '3001 bad TOKEN_REVOKED 1500,3000 bad RATE_LIMITED 1500,1 good OK ');
  add(4_000, 'good', 'RATE_LIMITED');
  add(4_001, 'bad', 'RATE_LIMITED');
  assert.equal(rows().slice(0, 2).join(), '4001 bad RATE_LIMITED 1501,4000 good RATE_LIMITED ', 'another token has its own row');
});

test('OBS-MCP-002 AC-4: a call that went through starts new rows, and refusals about two sessions stay apart', () => {
  const record = createExternalApiCallRecord();
  const add = (status: number, code: string, session?: string) => record.add({
    at: '1', tokenId: 't', tokenName: 'ci', kind: 'input', status, code, sourceIp: '::1', ...(session && { session: { sessionKey: session, name: session } }),
  });
  add(409, 'TARGET_NOT_LIVE', 'A');
  add(409, 'TARGET_NOT_LIVE', 'B');
  add(409, 'TARGET_NOT_LIVE', 'A');
  add(202, 'OK', 'C');
  add(202, 'OK', 'C');
  add(409, 'TARGET_NOT_LIVE', 'A');
  assert.equal(record.list().map((row) => [row.code, row.session?.name, row.count ?? 1].join(' ')).join(), 'TARGET_NOT_LIVE A 1,OK C 1,OK C 1,TARGET_NOT_LIVE A 2,TARGET_NOT_LIVE B 1');
});
