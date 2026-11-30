// FR-MEM-021 AC-1 AC-3: the browser reads the memory search state; FR-MEM-023 AC-7: an unusable
// memory.db answers 200 with state unavailable and a one-line reason.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { withLocalHttpServer } from '../testing/localHttpTestServer.js';
import { createMemoryRoutes } from './memoryRoutes.js';
import type { SearchStatus } from '../services/memory/search/MemorySearch.js';

async function get(statusOf: () => SearchStatus, p: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const app = express();
  app.use('/api/memory', createMemoryRoutes(statusOf));
  let result = { status: 0, json: {} as Record<string, unknown> };
  await withLocalHttpServer(app, async (fixture) => {
    const response = await fixture.request({ method: 'GET', path: p, headers: {} });
    result = { status: response.statusCode, json: JSON.parse(response.body) };
  });
  return result;
}

test('FR-MEM-021 AC-1: GET /api/memory/search-status answers the current status', async () => {
  const status: SearchStatus = {
    state: 'indexing', analyzer: 'kiwi', progress: { done: 3, total: 9 }, since: '2026-11-30T00:00:01.000Z',
    busySince: '2026-11-30T00:00:00.000Z', busyElapsedMs: 4200, reason: null,
  };
  let reads = 0;
  const answer = await get(() => { reads += 1; return status; }, '/api/memory/search-status');
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.json, status);
  assert.equal(reads, 1, 'read at request time, so busyElapsedMs is fresh');
});

test('FR-MEM-021 AC-3 / FR-MEM-023 AC-7: an unusable memory.db is 200 with unavailable and a one-line reason', async () => {
  const { unavailableSearchStatus } = await import('../services/memory/search/MemorySearch.js');
  const answer = await get(() => unavailableSearchStatus('memory.db schema 3 is newer\nthan this server (2)', new Date('2026-11-30T00:00:00.000Z')), '/api/memory/search-status');
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.json, {
    state: 'unavailable', analyzer: null, progress: null, since: '2026-11-30T00:00:00.000Z', busySince: null, busyElapsedMs: null,
    reason: 'memory.db schema 3 is newer than this server (2)',
  });
});
