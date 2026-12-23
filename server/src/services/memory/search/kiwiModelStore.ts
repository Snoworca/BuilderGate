// OPS-MEM-001: the Kiwi model is not packed into the release executable. The first time the memory
// search needs it, it is fetched from the pinned release archive (kiwiModel.json, the manifest the
// build already checks), every file is checked against its pinned SHA-256, and the checked folder is
// kept in the server data folder (beside memory.db) for every later start. All of it is streamed I/O
// in the background: nothing here blocks the event loop or the server start.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { createGunzip } from 'node:zlib';
import tarStream from 'tar-stream';

export interface KiwiModelManifest {
  version: string;
  url: string;
  archiveBytes?: number;
  archiveSha256?: string;
  archiveDir: string;
  files: ReadonlyArray<{ name: string; bytes: number; sha256: string }>;
}

// @req OPS-MEM-001 AC-3: waits between failed downloads; the last one repeats.
export const KIWI_MODEL_RETRY_DELAYS_MS: readonly number[] = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];
export const KIWI_MODEL_CONNECT_TIMEOUT_MS = 30_000;
export const KIWI_MODEL_TOTAL_TIMEOUT_MS = 10 * 60_000;

// @req OPS-MEM-001 AC-2: <data>/kiwi-model/v<version>, beside memory.db.
export function dataModelDir(dataDir: string, manifest: Pick<KiwiModelManifest, 'version'>): string {
  return join(dataDir, 'kiwi-model', `v${manifest.version}`);
}

/** Every listed file is there with its pinned size (cheap; the hashes are checked separately). */
export function modelFilesPresent(dir: string, manifest: KiwiModelManifest): boolean {
  return manifest.files.every((entry) => {
    try {
      return statSync(join(dir, entry.name)).size === entry.bytes;
    } catch {
      return false;
    }
  });
}

async function sha256OfFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

function hashing(hash: ReturnType<typeof createHash>): Transform {
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      done(null, chunk);
    },
  });
}

// @req OPS-MEM-001 AC-4: a file that does not match its pinned hash is deleted, never used.
export async function checkModelDir(dir: string, manifest: KiwiModelManifest, onDiscard: (name: string) => void = () => undefined): Promise<string[]> {
  const problems: string[] = [];
  for (const entry of manifest.files) {
    const file = join(dir, entry.name);
    if (!existsSync(file)) {
      problems.push(`${entry.name}: missing`);
      continue;
    }
    if ((await sha256OfFile(file)) !== entry.sha256) {
      rmSync(file, { force: true });
      onDiscard(entry.name);
      problems.push(`${entry.name}: SHA-256 does not match the pinned value`);
    }
  }
  return problems;
}

let stagingSequence = 0;

export interface DownloadOptions {
  manifest: KiwiModelManifest;
  targetDir: string;
  fetchImpl?: typeof fetch;
  connectTimeoutMs?: number;
  totalTimeoutMs?: number;
  /** A file removed because its hash did not match (AC-4). */
  onDiscard?: (name: string) => void;
}

// @req OPS-MEM-001 AC-2 AC-4
/** Streams the archive, takes out the listed files and installs them only when every one matches. */
export async function downloadKiwiModelTo(options: DownloadOptions): Promise<void> {
  const { manifest, targetDir } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  stagingSequence += 1;
  const staging = `${targetDir}.partial-${process.pid}-${Date.now()}-${stagingSequence}`;
  mkdirSync(staging, { recursive: true });
  const controller = new AbortController();
  const abortAfter = (what: string, ms: number) => setTimeout(() => controller.abort(new Error(`the Kiwi model download timed out (${what} ${ms} ms)`)), ms);
  const totalTimer = abortAfter('total', options.totalTimeoutMs ?? KIWI_MODEL_TOTAL_TIMEOUT_MS);
  const connectTimer = abortAfter('no response within', options.connectTimeoutMs ?? KIWI_MODEL_CONNECT_TIMEOUT_MS);
  totalTimer.unref?.();
  connectTimer.unref?.();
  try {
    const response = await fetchImpl(manifest.url, { signal: controller.signal });
    clearTimeout(connectTimer);
    if (!response.ok || !response.body) throw new Error(`download failed: HTTP ${response.status}`);
    const archiveHash = createHash('sha256');
    const wanted = new Map(manifest.files.map((entry) => [`${manifest.archiveDir}/${entry.name}`, entry.name]));
    const extract = tarStream.extract();
    extract.on('entry', (header, stream, next) => {
      const name = wanted.get(header.name.replace(/^\.\//, ''));
      if (!name) {
        stream.on('end', () => next());
        stream.resume();
        return;
      }
      pipeline(stream, createWriteStream(join(staging, name))).then(() => next(), (error: unknown) => next(error as Error));
    });
    await pipeline(
      Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>),
      hashing(archiveHash),
      createGunzip(),
      extract,
      { signal: controller.signal },
    );
    if (manifest.archiveSha256 && archiveHash.digest('hex') !== manifest.archiveSha256) {
      throw new Error('the downloaded archive does not match its pinned SHA-256');
    }
    const problems = await checkModelDir(staging, manifest, options.onDiscard);
    if (problems.length > 0) throw new Error(`the Kiwi model failed its check: ${problems.join('; ')}`);
    mkdirSync(dirname(targetDir), { recursive: true });
    rmSync(targetDir, { recursive: true, force: true });
    renameSync(staging, targetDir);
  } catch (error) {
    throw controller.signal.aborted && controller.signal.reason instanceof Error ? controller.signal.reason : error;
  } finally {
    clearTimeout(connectTimer);
    clearTimeout(totalTimer);
    rmSync(staging, { recursive: true, force: true });
  }
}

export type KiwiModelPhase = 'present' | 'missing' | 'checking' | 'downloading' | 'failed';

export interface KiwiModelGate {
  /** The model can be loaded now. */
  available(): boolean;
  /** The folder to load it from, or null. */
  modelDir(): string | null;
  /** The memory search needs the model: check or fetch it in the background, unless waiting out a backoff. */
  request(): void;
  /** FR-DEC-027 AC-6: check a folder an earlier run left in the data folder against the pinned hashes; never fetches. */
  checkOnDisk(): void;
  status(): { phase: KiwiModelPhase; reason: string | null };
  onAvailable(listener: () => void): void;
}

export interface KiwiModelGateOptions {
  manifest: KiwiModelManifest;
  /** Folders the build may have placed the model in (dev builds); used as they are. */
  builtInDirs: readonly string[];
  /** The server data folder (where memory.db lives). */
  dataDir: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createKiwiModelGate(options: KiwiModelGateOptions): KiwiModelGate {
  const { manifest } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.log(line));
  const target = dataModelDir(options.dataDir, manifest);
  const builtIn = options.builtInDirs.find((dir) => modelFilesPresent(dir, manifest)) ?? null;
  let checked: string | null = builtIn;
  let phase: KiwiModelPhase = builtIn ? 'present' : 'missing';
  let reason: string | null = null;
  let failures = 0;
  let retryAt = 0;
  let requested = false;
  let onDisk: Promise<boolean> | null = null;
  const listeners: Array<() => void> = [];

  // @req OPS-MEM-001 AC-4: a folder from an earlier run is used only after its hashes are checked.
  /** Whether the data folder holds the model with every pinned hash; one check at a time, shared by its callers. */
  function checkDataFolder(): Promise<boolean> {
    onDisk ??= (async () => {
      if (!existsSync(target)) return false;
      const problems = await checkModelDir(target, manifest, (name) => log(`[memory-search] deleted ${name}: it does not match its pinned SHA-256`));
      return problems.length === 0;
    })().finally(() => { onDisk = null; });
    return onDisk;
  }

  function becomeAvailable(): void {
    if (checked !== null) return;
    checked = target;
    phase = 'present';
    failures = 0;
    log(`[memory-search] the Kiwi model ${manifest.version} is ready in ${target}`);
    for (const listener of listeners) listener();
  }

  async function obtain(): Promise<void> {
    if (existsSync(target)) {
      phase = 'checking';
      if (await checkDataFolder()) return;
    }
    phase = 'downloading';
    log(`[memory-search] downloading the Kiwi model ${manifest.version} (${manifest.archiveBytes ?? '?'} bytes) into ${target}`);
    await downloadKiwiModelTo({
      manifest,
      targetDir: target,
      fetchImpl: options.fetchImpl,
      onDiscard: (name) => log(`[memory-search] deleted ${name}: it does not match its pinned SHA-256`),
    });
  }

  return {
    available: () => checked !== null,
    modelDir: () => checked,
    status: () => ({ phase, reason }),
    onAvailable: (listener) => { listeners.push(listener); },
    checkOnDisk() {
      if (checked !== null || requested || onDisk !== null) return;
      const before = phase;
      phase = 'checking';
      checkDataFolder().catch(() => false).then((present) => {
        if (present) becomeAvailable();
        else if (!requested && checked === null) phase = before;
      });
    },
    request() {
      if (checked !== null || requested) return;
      if (phase === 'failed' && now() < retryAt) return;
      requested = true;
      reason = null;
      phase = 'checking';
      obtain().then(() => {
        requested = false;
        becomeAvailable();
      }, (error: unknown) => {
        requested = false;
        failures += 1;
        const delay = KIWI_MODEL_RETRY_DELAYS_MS[Math.min(failures, KIWI_MODEL_RETRY_DELAYS_MS.length) - 1];
        retryAt = now() + delay;
        phase = 'failed';
        reason = `the Kiwi model could not be downloaded: ${errorText(error)}`;
        log(`[memory-search] ${reason}; trying again when needed after ${Math.round(delay / 1000)} s`);
      });
    },
  };
}
