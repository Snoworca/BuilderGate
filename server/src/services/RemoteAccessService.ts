/**
 * Remote access through an embedded userspace WireGuard sidecar (bg-wg).
 * @req FR-WG-001 AC-1 AC-2 AC-3 AC-4 AC-5 AC-6
 * @req FR-WG-002 AC-1 AC-2 AC-3 AC-4 AC-5
 * @req FR-WG-003 AC-1 AC-2
 *
 * Settings, the server key pair and the device list live in data/remote-access.json. The server
 * private key is stored encrypted with the server's CryptoService and handed to the sidecar only
 * on its standard input. A device's private key exists only in the response that shows its
 * config once; only the public key is stored.
 *
 * The sidecar speaks newline-delimited JSON on stdin/stdout (see the shared contract). Closing
 * its stdin makes it shut the device down and exit, which is how it is stopped; the server's
 * own exit closes that pipe too, and an exit hook kills any child still alive.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { publishStoreAtomically } from '../utils/atomicStoreWrite.js';
import { AppError, ErrorCode } from '../utils/errors.js';

export const TUNNEL_SERVER_ADDRESS = '10.77.0.1';
const TUNNEL_PREFIX = '10.77.0.';
const FIRST_DEVICE_HOST = 2;
const LAST_DEVICE_HOST = 254;
const TUNNEL_PROXY_PORT = 443;
export const DEFAULT_LISTEN_PORT = 51820;
export const DEVICE_NAME_MAX_LENGTH = 40;
const DEFAULT_DATA_PATH = './data/remote-access.json';
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const STATUS_REQUEST_TIMEOUT_MS = 3_000;
const DEFAULT_STATUS_POLL_MS = 15_000;
const DEFAULT_RESTART_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
/** A sidecar that stayed up this long before dying starts its backoff from the beginning again. */
const STABLE_UPTIME_MS = 60_000;
const STOP_GRACE_MS = 3_000;
const SIDECAR_ENV_KEY = 'BUILDERGATE_WG_SIDECAR';
const SERVER_ROOT_ENV_KEY = 'BUILDERGATE_SERVER_ROOT';
// The packaged executable is CJS, where import.meta.url is undefined: take __dirname there.
const MODULE_DIR = typeof __dirname === 'string'
  ? __dirname
  : path.dirname(fileURLToPath(import.meta.url));

export type RemoteAccessState = 'off' | 'starting' | 'running' | 'error';

export interface RemoteAccessSettings {
  enabled: boolean;
  listenPort: number;
  endpointHost: string;
  tunnelOnly: boolean;
}

interface StoredDevice {
  id: string;
  name: string;
  publicKey: string;
  address: string;
  createdAt: string;
}

interface RemoteAccessFile {
  version: 1;
  settings: RemoteAccessSettings;
  serverKey?: { publicKey: string; privateKeyEncrypted: string };
  devices: StoredDevice[];
}

export interface RemoteAccessDevice {
  id: string;
  name: string;
  address: string;
  createdAt: string;
  lastHandshakeAt: string | null;
}

export interface RemoteAccessStatus extends RemoteAccessSettings {
  state: RemoteAccessState;
  error: string | null;
  serverPublicKey: string | null;
  tunnelAddress: string;
  sidecarAvailable: boolean;
  devices: RemoteAccessDevice[];
}

export interface AddDeviceResult {
  device: RemoteAccessDevice;
  config: string;
  qrSvg: string;
}

export interface RemoteAccessCipher {
  encrypt(plain: string): string;
  decrypt(stored: string): string;
}

export interface RemoteAccessServiceOptions {
  cipher: RemoteAccessCipher;
  dataPath?: string;
  /** Path of the bg-wg binary, or null when none is installed. Defaults to resolveSidecarBinary(). */
  resolveBinary?: () => string | null;
  /**
   * SEC-BGSTAB-009: the loopback port the tunnel hands its connections to (utils/tunnelEntrance.ts), not
   * the HTTPS port itself: there a remote device would look like this computer. Without it the
   * sidecar does not start.
   */
  proxyPort?: () => number | Promise<number>;
  requestTimeoutMs?: number;
  statusPollMs?: number;
  restartDelaysMs?: number[];
}

const DEFAULT_SETTINGS: RemoteAccessSettings = {
  enabled: false,
  listenPort: DEFAULT_LISTEN_PORT,
  endpointHost: '',
  tunnelOnly: false,
};

// ---------------------------------------------------------------------------
// Keys and config text
// ---------------------------------------------------------------------------

const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

/** A WireGuard key pair: 32-byte X25519 keys in standard base64 (44 characters). */
export function generateWireGuardKeyPair(): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('x25519');
  const d = (privateKey.export({ format: 'jwk' }) as { d: string }).d;
  const x = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
  return {
    privateKey: Buffer.from(d, 'base64url').toString('base64'),
    publicKey: Buffer.from(x, 'base64url').toString('base64'),
  };
}

export function publicKeyFromPrivate(privateKeyBase64: string): string {
  const raw = Buffer.from(privateKeyBase64, 'base64');
  if (raw.length !== 32) throw new Error('A WireGuard private key is 32 bytes');
  const key = crypto.createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, raw]), format: 'der', type: 'pkcs8' });
  const x = (crypto.createPublicKey(key).export({ format: 'jwk' }) as { x: string }).x;
  return Buffer.from(x, 'base64url').toString('base64');
}

/**
 * wg-quick text for the WireGuard apps. Exactly these keys: the iOS app refuses a config that has
 * any key it does not know (FR-WG-002 AC-1).
 */
export function buildDeviceConfig(input: {
  devicePrivateKey: string;
  address: string;
  serverPublicKey: string;
  endpointHost: string;
  listenPort: number;
}): string {
  const host = net.isIP(input.endpointHost) === 6 ? `[${input.endpointHost}]` : input.endpointHost;
  return [
    '[Interface]',
    `PrivateKey = ${input.devicePrivateKey}`,
    `Address = ${input.address}/32`,
    '',
    '[Peer]',
    `PublicKey = ${input.serverPublicKey}`,
    `Endpoint = ${host}:${input.listenPort}`,
    `AllowedIPs = ${TUNNEL_SERVER_ADDRESS}/32`,
    'PersistentKeepalive = 25',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Binary resolution, tunnel-only flag
// ---------------------------------------------------------------------------

export function resolveSidecarBinary(input: {
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  serverRoot?: string;
  platform?: NodeJS.Platform;
  exists?: (p: string) => boolean;
} = {}): string | null {
  const env = input.env ?? process.env;
  const platform = input.platform ?? process.platform;
  const exists = input.exists ?? ((p: string) => {
    try { return fs.statSync(p).isFile(); } catch { return false; }
  });
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const name = platform === 'win32' ? 'bg-wg.exe' : 'bg-wg';
  const serverRoot = input.serverRoot
    ?? (env[SERVER_ROOT_ENV_KEY]?.trim() ? path.resolve(env[SERVER_ROOT_ENV_KEY]!.trim()) : path.join(MODULE_DIR, '../..'));
  const configured = env[SIDECAR_ENV_KEY]?.trim();
  if (configured) return exists(configured) ? configured : null;
  const candidates = [
    pathApi.join(pathApi.dirname(input.execPath ?? process.execPath), name),
    pathApi.join(serverRoot, 'wg-sidecar', 'dist', name),
  ];
  return candidates.find(exists) ?? null;
}

/**
 * The stored "tunnel only" flag, read synchronously before the HTTPS server listens. Anything
 * unreadable counts as off, which keeps the default behaviour (FR-WG-003 AC-1).
 */
export function readTunnelOnlySetting(dataPath: string = DEFAULT_DATA_PATH): boolean {
  try {
    const file = JSON.parse(fs.readFileSync(path.resolve(dataPath), 'utf-8')) as Partial<RemoteAccessFile>;
    return file?.settings?.tunnelOnly === true;
  } catch {
    return false;
  }
}

/** The host the HTTPS server listens on: loopback only in tunnel-only mode, all interfaces otherwise. */
export function httpsListenHost(tunnelOnly: boolean): string | undefined {
  return tunnelOnly ? '127.0.0.1' : undefined;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function invalid(message: string): AppError {
  return new AppError(ErrorCode.VALIDATION_ERROR, message);
}

const HOSTNAME_RE = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

function normalizeEndpointHost(raw: unknown): string {
  if (typeof raw !== 'string') throw invalid('endpointHost must be a string');
  const host = raw.trim();
  if (host === '') return '';
  if (net.isIP(host) !== 0 || HOSTNAME_RE.test(host)) return host;
  throw invalid('endpointHost must be an IP address or a domain name');
}

function normalizeDeviceName(raw: unknown): string {
  if (typeof raw !== 'string') throw invalid('name must be a string');
  const name = raw.trim();
  if (name.length < 1 || name.length > DEVICE_NAME_MAX_LENGTH || /[\u0000-\u001f\u007f]/.test(name)) {
    throw invalid(`name must be 1-${DEVICE_NAME_MAX_LENGTH} characters`);
  }
  return name;
}

function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1024 && value <= 65535;
}

function sanitizeSettings(raw: unknown): RemoteAccessSettings {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<RemoteAccessSettings>;
  let endpointHost = '';
  try { endpointHost = normalizeEndpointHost(s.endpointHost ?? ''); } catch { /* keep default */ }
  return {
    enabled: s.enabled === true,
    listenPort: isValidPort(s.listenPort) ? s.listenPort : DEFAULT_LISTEN_PORT,
    endpointHost,
    tunnelOnly: s.tunnelOnly === true,
  };
}

function isStoredDevice(value: unknown): value is StoredDevice {
  const d = value as StoredDevice;
  return !!d && typeof d.id === 'string' && typeof d.name === 'string' && typeof d.publicKey === 'string'
    && typeof d.address === 'string' && d.address.startsWith(TUNNEL_PREFIX) && typeof d.createdAt === 'string';
}

// ---------------------------------------------------------------------------
// Sidecar process
// ---------------------------------------------------------------------------

interface SidecarResponse {
  id?: number;
  ok?: boolean;
  error?: string;
  event?: string;
  message?: string;
  peers?: Array<{ publicKey: string; lastHandshakeUnix: number; rxBytes?: number; txBytes?: number }>;
}

const liveChildren = new Set<ChildProcess>();
let exitHookInstalled = false;
function trackChild(child: ChildProcess): void {
  liveChildren.add(child);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    // Server shutdown (FR-WG-001 AC-2): the stdin pipe closes with this process anyway; this
    // also covers a sidecar that does not react to EOF.
    process.on('exit', () => {
      for (const c of liveChildren) {
        try { c.kill(); } catch { /* already gone */ }
      }
    });
  }
  child.once('exit', () => liveChildren.delete(child));
}

class SidecarProcess {
  private readonly child: ChildProcess;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (r: SidecarResponse) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  exited = false;
  intentional = false;
  readonly startedAt = Date.now();
  readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>;

  constructor(binary: string, onEvent: (message: string) => void) {
    // The key goes over stdin only (FR-WG-001 AC-4); argv is empty and env is the server's own.
    this.child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    trackChild(this.child);
    this.exitPromise = new Promise((resolve) => {
      let spawnError: Error | undefined;
      this.child.once('error', (error) => {
        spawnError = error;
        // A spawn failure (ENOENT, EACCES) never emits 'exit'.
        if (this.child.pid === undefined) this.finish(resolve, null, null, error);
      });
      this.child.once('exit', (code, signal) => this.finish(resolve, code, signal, spawnError));
    });
    this.child.stdin!.on('error', () => undefined);
    const lines = readline.createInterface({ input: this.child.stdout! });
    lines.on('line', (line) => {
      if (!line.trim()) return;
      let msg: SidecarResponse;
      try { msg = JSON.parse(line); } catch { return; }
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      } else if (msg.event === 'error' && typeof msg.message === 'string') {
        onEvent(msg.message);
      }
    });
    this.child.stderr!.on('data', (chunk: Buffer) => {
      for (const l of chunk.toString('utf8').split('\n')) if (l.trim()) console.log(`[RemoteAccess] bg-wg: ${l.trim()}`);
    });
  }

  private finish(
    resolve: (v: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => void,
    code: number | null,
    signal: NodeJS.Signals | null,
    error?: Error,
  ): void {
    if (this.exited) return;
    this.exited = true;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('The sidecar exited'));
    }
    this.pending.clear();
    resolve({ code, signal, error });
  }

  request(op: string, payload: Record<string, unknown> = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<SidecarResponse> {
    if (this.exited) return Promise.reject(new Error('The sidecar is not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The sidecar did not answer "${op}" within ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin!.write(`${JSON.stringify({ id, op, ...payload })}\n`);
    });
  }

  async close(): Promise<void> {
    this.intentional = true;
    if (this.exited) return;
    this.child.stdin!.end();
    const timer = setTimeout(() => { try { this.child.kill('SIGKILL'); } catch { /* gone */ } }, STOP_GRACE_MS);
    await this.exitPromise;
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class RemoteAccessService {
  private readonly dataFilePath: string;
  private readonly cipher: RemoteAccessCipher;
  private readonly resolveBinary: () => string | null;
  private readonly proxyPort: () => number | Promise<number>;
  private readonly requestTimeoutMs: number;
  private readonly statusPollMs: number;
  private readonly restartDelaysMs: number[];

  private settings: RemoteAccessSettings = { ...DEFAULT_SETTINGS };
  private serverKey: RemoteAccessFile['serverKey'];
  private devices: StoredDevice[] = [];
  private readonly handshakes = new Map<string, number>();

  private state: RemoteAccessState = 'off';
  private error: string | null = null;
  private sidecar: SidecarProcess | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private restartAttempt = 0;
  private shuttingDown = false;
  private chain: Promise<unknown> = Promise.resolve();
  private initialized: Promise<void> | null = null;

  constructor(options: RemoteAccessServiceOptions) {
    this.dataFilePath = path.resolve(options.dataPath ?? DEFAULT_DATA_PATH);
    this.cipher = options.cipher;
    this.resolveBinary = options.resolveBinary ?? (() => resolveSidecarBinary());
    this.proxyPort = options.proxyPort ?? (() => Promise.reject(new Error('No tunnel entrance is configured')));
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.statusPollMs = options.statusPollMs ?? DEFAULT_STATUS_POLL_MS;
    this.restartDelaysMs = options.restartDelaysMs?.length ? options.restartDelaysMs : DEFAULT_RESTART_DELAYS_MS;
  }

  ensureInitialized(): Promise<void> {
    if (!this.initialized) {
      this.initialized = this.initialize().catch((error) => {
        this.initialized = null;
        throw error;
      });
    }
    return this.initialized;
  }

  private async initialize(): Promise<void> {
    await fsp.mkdir(path.dirname(this.dataFilePath), { recursive: true });
    try {
      const file = JSON.parse(await fsp.readFile(this.dataFilePath, 'utf-8')) as RemoteAccessFile;
      if (file.version !== 1 || !Array.isArray(file.devices)) throw new Error('Invalid remote-access file format');
      this.settings = sanitizeSettings(file.settings);
      this.devices = file.devices.filter(isStoredDevice);
      const key = file.serverKey;
      if (key && typeof key.publicKey === 'string' && typeof key.privateKeyEncrypted === 'string') this.serverKey = key;
    } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        console.warn('[RemoteAccess] Could not read remote-access.json, starting empty:', error?.message);
        await fsp.rename(this.dataFilePath, `${this.dataFilePath}.corrupt-${Date.now()}`).catch(() => undefined);
      }
      this.settings = { ...DEFAULT_SETTINGS };
      this.devices = [];
    }
    // FR-WG-001 AC-5: one server key pair, created once and reused.
    if (!this.serverKey) {
      const pair = generateWireGuardKeyPair();
      this.serverKey = { publicKey: pair.publicKey, privateKeyEncrypted: this.cipher.encrypt(pair.privateKey) };
      await this.flush();
    }
  }

  private async flush(): Promise<void> {
    const file: RemoteAccessFile = { version: 1, settings: this.settings, serverKey: this.serverKey, devices: this.devices };
    await publishStoreAtomically(this.dataFilePath, JSON.stringify(file, null, 2));
  }

  /** Runs one operation at a time: settings, devices and sidecar lifecycle never interleave. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(() => this.ensureInitialized()).then(fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  getStatus(): RemoteAccessStatus {
    return {
      ...this.settings,
      state: this.state,
      error: this.error,
      serverPublicKey: this.serverKey?.publicKey ?? null,
      tunnelAddress: TUNNEL_SERVER_ADDRESS,
      sidecarAvailable: this.resolveBinary() !== null,
      devices: this.devices.map((d) => this.toPublicDevice(d)),
    };
  }

  private toPublicDevice(d: StoredDevice): RemoteAccessDevice {
    const hs = this.handshakes.get(d.publicKey);
    return {
      id: d.id,
      name: d.name,
      address: d.address,
      createdAt: d.createdAt,
      lastHandshakeAt: hs && hs > 0 ? new Date(hs * 1000).toISOString() : null,
    };
  }

  /** Starts the sidecar at server boot when remote access was left on. */
  start(): Promise<void> {
    this.shuttingDown = false;
    return this.serial(async () => {
      if (this.settings.enabled && !this.sidecar) await this.startSidecar();
    });
  }

  /** Server shutdown (FR-WG-001 AC-2). */
  async stop(): Promise<void> {
    this.shuttingDown = true;
    this.clearRestartTimer();
    await this.serial(() => this.stopSidecar());
  }

  async updateSettings(patch: Partial<Record<keyof RemoteAccessSettings, unknown>>): Promise<RemoteAccessStatus> {
    const body = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>;
    const next: Partial<RemoteAccessSettings> = {};
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw invalid('enabled must be a boolean');
      next.enabled = body.enabled;
    }
    if (body.listenPort !== undefined) {
      if (!isValidPort(body.listenPort)) throw invalid('listenPort must be an integer from 1024 to 65535');
      next.listenPort = body.listenPort;
    }
    if (body.endpointHost !== undefined) next.endpointHost = normalizeEndpointHost(body.endpointHost);
    if (body.tunnelOnly !== undefined) {
      if (typeof body.tunnelOnly !== 'boolean') throw invalid('tunnelOnly must be a boolean');
      next.tunnelOnly = body.tunnelOnly;
    }
    if (next.enabled === true && this.resolveBinary() === null) {
      throw new AppError(ErrorCode.REMOTE_ACCESS_SIDECAR_UNAVAILABLE);
    }

    return this.serial(async () => {
      const before = this.settings;
      this.settings = { ...before, ...next };
      await this.flush();
      const s = this.settings;
      const changed = before.enabled !== s.enabled || before.listenPort !== s.listenPort || before.endpointHost !== s.endpointHost;
      if (!s.enabled) {
        await this.stopSidecar();
      } else if (changed || !this.sidecar) {
        // FR-WG-001 AC-6: a new port or address restarts the sidecar. tunnelOnly alone does not;
        // it takes effect when the server starts next (FR-WG-003 AC-2).
        this.clearRestartTimer();
        this.restartAttempt = 0;
        await this.stopSidecar();
        await this.startSidecar();
      }
      return this.getStatus();
    });
  }

  async addDevice(rawName: unknown): Promise<AddDeviceResult> {
    const name = normalizeDeviceName(rawName);
    return this.serial(async () => {
      if (!this.settings.endpointHost) throw new AppError(ErrorCode.REMOTE_ACCESS_ENDPOINT_REQUIRED);
      const used = new Set(this.devices.map((d) => d.address));
      let address: string | null = null;
      for (let host = FIRST_DEVICE_HOST; host <= LAST_DEVICE_HOST; host += 1) {
        if (!used.has(`${TUNNEL_PREFIX}${host}`)) { address = `${TUNNEL_PREFIX}${host}`; break; }
      }
      if (!address) throw new AppError(ErrorCode.REMOTE_ACCESS_SUBNET_FULL);

      const pair = generateWireGuardKeyPair();
      const stored: StoredDevice = {
        id: crypto.randomUUID(),
        name,
        publicKey: pair.publicKey,
        address,
        createdAt: new Date().toISOString(),
      };
      this.devices = [...this.devices, stored];
      await this.flush();

      if (this.sidecar && this.state === 'running') {
        try {
          await this.call('addPeer', { publicKey: stored.publicKey, allowedIp: `${address}/32` });
        } catch (error) {
          console.warn('[RemoteAccess] addPeer failed, restarting the sidecar:', (error as Error).message);
          await this.restartNow();
        }
      }

      const config = buildDeviceConfig({
        devicePrivateKey: pair.privateKey,
        address,
        serverPublicKey: this.serverKey!.publicKey,
        endpointHost: this.settings.endpointHost,
        listenPort: this.settings.listenPort,
      });
      const qrSvg = await QRCode.toString(config, { type: 'svg', errorCorrectionLevel: 'M', margin: 2 });
      return { device: this.toPublicDevice(stored), config, qrSvg };
    });
  }

  async removeDevice(id: string): Promise<void> {
    return this.serial(async () => {
      const device = this.devices.find((d) => d.id === id);
      if (!device) throw new AppError(ErrorCode.REMOTE_ACCESS_DEVICE_NOT_FOUND);
      this.devices = this.devices.filter((d) => d.id !== id);
      this.handshakes.delete(device.publicKey);
      await this.flush();
      if (this.sidecar && this.state === 'running') {
        try {
          // FR-WG-002 AC-5: the key stops working now, without a restart.
          await this.call('removePeer', { publicKey: device.publicKey });
        } catch (error) {
          // The key must not stay usable: a restart rebuilds the peer list from the store.
          console.warn('[RemoteAccess] removePeer failed, restarting the sidecar:', (error as Error).message);
          await this.restartNow();
        }
      }
    });
  }

  /** Asks the sidecar for peer handshakes (FR-WG-002 AC-4). Does nothing while it is not running. */
  async refreshPeerStatus(): Promise<void> {
    const sidecar = this.sidecar;
    if (!sidecar || this.state !== 'running') return;
    const res = await sidecar.request('status', {}, Math.min(this.requestTimeoutMs, STATUS_REQUEST_TIMEOUT_MS));
    if (!res.ok || !Array.isArray(res.peers)) return;
    for (const peer of res.peers) {
      if (typeof peer?.publicKey === 'string' && typeof peer.lastHandshakeUnix === 'number') {
        this.handshakes.set(peer.publicKey, peer.lastHandshakeUnix);
      }
    }
  }

  // -- lifecycle (always called inside serial) ------------------------------

  private async call(op: string, payload: Record<string, unknown>): Promise<SidecarResponse> {
    const res = await this.sidecar!.request(op, payload, this.requestTimeoutMs);
    if (!res.ok) throw new Error(res.error || `${op} failed`);
    return res;
  }

  private async restartNow(): Promise<void> {
    await this.stopSidecar();
    if (this.settings.enabled) await this.startSidecar();
  }

  private async startSidecar(): Promise<void> {
    if (this.shuttingDown) return;
    const binary = this.resolveBinary();
    if (!binary) {
      this.setState('error', 'The WireGuard sidecar (bg-wg) is not installed');
      return;
    }
    let privateKey: string;
    try {
      privateKey = this.cipher.decrypt(this.serverKey!.privateKeyEncrypted);
    } catch (error) {
      this.setState('error', `The server key could not be decrypted: ${(error as Error).message}`);
      return;
    }

    this.setState('starting', null);
    const sidecar = new SidecarProcess(binary, (message) => {
      console.warn(`[RemoteAccess] sidecar error: ${message}`);
    });
    this.sidecar = sidecar;
    void sidecar.exitPromise.then((info) => this.onSidecarExit(sidecar, info));

    try {
      // @req SEC-BGSTAB-009 AC-1
      const proxyPort = await this.proxyPort();
      const res = await sidecar.request('start', {
        privateKey,
        listenPort: this.settings.listenPort,
        address: TUNNEL_SERVER_ADDRESS,
        proxyPort: TUNNEL_PROXY_PORT,
        proxyTarget: `127.0.0.1:${proxyPort}`,
        peers: this.devices.map((d) => ({ publicKey: d.publicKey, allowedIp: `${d.address}/32` })),
      }, this.requestTimeoutMs);
      if (!res.ok) {
        // A refused start (port in use, bad key) is a settings problem: show it, do not loop.
        await sidecar.close();
        if (this.sidecar === sidecar) this.sidecar = null;
        this.setState('error', res.error || 'The sidecar refused to start');
        return;
      }
      if (this.sidecar !== sidecar || sidecar.exited) return;
      this.setState('running', null);
      this.startPolling();
    } catch (error) {
      if (sidecar.exited && !sidecar.intentional) return; // onSidecarExit reports and restarts
      await sidecar.close();
      if (this.sidecar === sidecar) this.sidecar = null;
      this.setState('error', (error as Error).message);
    }
  }

  private async stopSidecar(): Promise<void> {
    this.stopPolling();
    const sidecar = this.sidecar;
    this.sidecar = null;
    if (sidecar) await sidecar.close();
    this.setState('off', null);
  }

  private onSidecarExit(sidecar: SidecarProcess, info: { code: number | null; signal: NodeJS.Signals | null; error?: Error }): void {
    if (sidecar.intentional) return;
    if (this.sidecar === sidecar) this.sidecar = null;
    this.stopPolling();
    const reason = info.error
      ? info.error.message
      : `exit code ${info.code ?? 'none'}${info.signal ? `, signal ${info.signal}` : ''}`;
    // FR-WG-001 AC-3: show the error and try again with backoff.
    this.setState('error', `The sidecar exited unexpectedly (${reason})`);
    console.warn(`[RemoteAccess] ${this.error}`);
    if (!this.settings.enabled || this.shuttingDown) return;
    if (Date.now() - sidecar.startedAt >= STABLE_UPTIME_MS) this.restartAttempt = 0;
    const delay = this.restartDelaysMs[Math.min(this.restartAttempt, this.restartDelaysMs.length - 1)];
    this.restartAttempt += 1;
    this.clearRestartTimer();
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.serial(async () => {
        if (this.settings.enabled && !this.sidecar && !this.shuttingDown) await this.startSidecar();
      }).catch((error) => console.warn('[RemoteAccess] restart failed:', error));
    }, delay);
    this.restartTimer.unref();
  }

  private setState(state: RemoteAccessState, error: string | null): void {
    this.state = state;
    this.error = error;
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }

  private startPolling(): void {
    this.stopPolling();
    this.pollTimer = setInterval(() => {
      this.refreshPeerStatus().catch(() => undefined);
    }, this.statusPollMs);
    this.pollTimer.unref();
  }

  private stopPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }
}

let defaultRemoteAccessService: RemoteAccessService | null = null;

/** The process-wide service at ./data/remote-access.json; the first call fixes its options. */
export function getDefaultRemoteAccessService(options: RemoteAccessServiceOptions): RemoteAccessService {
  if (!defaultRemoteAccessService) defaultRemoteAccessService = new RemoteAccessService(options);
  return defaultRemoteAccessService;
}
