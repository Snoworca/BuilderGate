// Starts the memory search worker from its bundled CommonJS source (CON-MEM-004 AC-6): eval, like the
// git worker, so the same code runs from tsx, from dist and from the packaged executable.
import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import type { SearchWorkerPort } from './MemorySearch.js';
import type { FromSearchWorker } from './searchProtocol.js';

export function startSearchWorker(workerFile: string): SearchWorkerPort {
  const source = readFileSync(workerFile, 'utf8');
  // execArgv: [] so the worker does not load the parent's loaders (tsx in tests).
  const worker = new Worker(source, { eval: true, execArgv: [] });
  // An idle worker never keeps the process alive; MemorySearch ends it after ten idle minutes.
  worker.unref();
  let exitListener: (reason: string) => void = () => undefined;
  let ended = false;
  const end = (reason: string) => {
    if (ended) return;
    ended = true;
    exitListener(reason);
  };
  worker.on('error', (error) => end(`the search worker failed: ${error.message}`));
  worker.on('exit', (code) => end(`the search worker exited with code ${code}`));
  return {
    post: (message, transfer) => worker.postMessage(message, transfer ? [...transfer] : []),
    onMessage: (listener) => { worker.on('message', (message: FromSearchWorker) => listener(message)); },
    onExit: (listener) => { exitListener = listener; },
    terminate: async () => {
      ended = true;
      await worker.terminate();
    },
  };
}
