// FR-MEM-020 AC-7: a search worker that ends on its own is reported to MemorySearch as an exit;
// one ended on purpose is not.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startSearchWorker } from './searchWorkerHost.js';

function workerFile(source: string): { file: string; dispose: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-search-host-'));
  const file = path.join(dir, 'worker.cjs');
  fs.writeFileSync(file, source);
  return { file, dispose: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('FR-MEM-020 AC-7: a worker that exits by itself is reported with its exit code', async () => {
  const { file, dispose } = workerFile("require('node:worker_threads').parentPort.once('message', () => process.exit(3));");
  try {
    const port = startSearchWorker(file);
    const reason = await new Promise<string>((resolve) => {
      port.onExit(resolve);
      port.post({ type: 'removed', corpus: 'memory', id: 1 });
    });
    assert.match(reason, /code 3/);
  } finally {
    dispose();
  }
});

test('FR-MEM-020 AC-7: a worker that throws is reported as failed', async () => {
  const { file, dispose } = workerFile("require('node:worker_threads').parentPort.once('message', () => { throw new Error('boom'); });");
  try {
    const port = startSearchWorker(file);
    const reason = await new Promise<string>((resolve) => {
      port.onExit(resolve);
      port.post({ type: 'removed', corpus: 'memory', id: 1 });
    });
    assert.match(reason, /boom/);
  } finally {
    dispose();
  }
});

test('FR-MEM-019 AC-9: terminate is not reported as a failure, and messages come back', async () => {
  const { file, dispose } = workerFile("const { parentPort } = require('node:worker_threads'); parentPort.on('message', (m) => parentPort.postMessage({ type: 'fatal', corpus: m.corpus, message: 'echo ' + m.type }));");
  try {
    const port = startSearchWorker(file);
    let exited = false;
    port.onExit(() => { exited = true; });
    const reply = await new Promise((resolve) => {
      port.onMessage(resolve);
      port.post({ type: 'changed', corpus: 'memory', id: 1 });
    });
    assert.deepEqual(reply, { type: 'fatal', corpus: 'memory', message: 'echo changed' });
    await port.terminate();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(exited, false);
  } finally {
    dispose();
  }
});
