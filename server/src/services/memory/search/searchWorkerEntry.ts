// The search worker of the memory and decision corpora (PERF-MEM-002, FR-DEC-024 AC-5). Bundled into one CommonJS file by
// server/tools/memory-search-assets.mjs and started with eval (CON-MEM-004 AC-6).
import { parentPort } from 'node:worker_threads';
import initKiwi from 'kiwi-nlp/dist/build/kiwi-wasm.js';
import { loadSqlite } from '../../../utils/nodeSqlite.js';
import { kiwiLogLine } from './kiwiLog.js';
import { createSearchWorkerCore } from './searchWorkerCore.js';
import { SEARCH_TABLES, createSqliteSearchStore } from './searchStore.js';
import type { KoreanTokenizer, MorphemeToken } from './searchAnalyzer.js';
import type { KiwiBytes, ToSearchWorker } from './searchProtocol.js';

interface KiwiModule {
  api(request: string): string;
  FS: { mkdir(path: string): void; writeFile(path: string, data: Uint8Array): void; unlink(path: string): void; rmdir(path: string): void };
}

type InstantiateWasm = (imports: WebAssembly.Imports, done: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void) => object;

const MODEL_DIR = 'model';

// @req CON-MEM-004 AC-2: seven files, the three default dictionaries off.
async function loadKiwi(bytes: KiwiBytes): Promise<KoreanTokenizer> {
  const instantiateWasm: InstantiateWasm = (imports, done) => {
    void WebAssembly.instantiate(bytes.wasm, imports).then((result) => done(result.instance, result.module));
    return {};
  };
  const log = (text: string) => {
    const line = kiwiLogLine(text);
    if (line) console.error(line);
  };
  type Options = { instantiateWasm: InstantiateWasm; print: (text: string) => void; printErr: (text: string) => void };
  const kiwi = await (initKiwi as unknown as (options: Options) => Promise<KiwiModule>)({ instantiateWasm, print: log, printErr: log });
  const call = (request: object): unknown => JSON.parse(kiwi.api(JSON.stringify(request)));
  kiwi.FS.mkdir(MODEL_DIR);
  const names = Object.keys(bytes.model);
  for (const name of names) kiwi.FS.writeFile(`${MODEL_DIR}/${name}`, new Uint8Array(bytes.model[name]));
  let id: unknown;
  try {
    id = call({ method: 'build', args: [{ modelPath: MODEL_DIR, loadDefaultDict: false, loadMultiDict: false, loadTypoDict: false }] });
  } finally {
    for (const name of names) kiwi.FS.unlink(`${MODEL_DIR}/${name}`);
    kiwi.FS.rmdir(MODEL_DIR);
  }
  const tokenize: KoreanTokenizer = (text) => call({ method: 'tokenize', id, args: [text] }) as MorphemeToken[];
  // A model that built but cannot analyze (a missing nounchr.mdl aborts here) is a load failure.
  if (!Array.isArray(tokenize('기억 검색'))) throw new Error('Kiwi answered no tokens');
  return tokenize;
}

async function main(): Promise<void> {
  const port = parentPort;
  if (!port) return;
  const sqlite = await loadSqlite();
  const core = createSearchWorkerCore({
    openStore: (dbPath, corpus) => {
      if (!sqlite) throw new Error('node:sqlite is not available in this Node.js');
      const db = new sqlite.DatabaseSync(dbPath);
      db.exec('PRAGMA busy_timeout = 2000');
      return createSqliteSearchStore(db, SEARCH_TABLES[corpus]);
    },
    loadKiwi,
    post: (message) => port.postMessage(message),
  });
  port.on('message', (message: ToSearchWorker) => { void core.receive(message); });
}

void main();
