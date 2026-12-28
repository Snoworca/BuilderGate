// SEC-BGSTAB-007 (#506): the one place the master key comes from. It is random, made once per
// installation, and kept in a file beside the config, so the daemon preflight and the server find
// the same one. Older versions derived the key from facts about the host that others can know; that
// key is only used to read what those versions stored.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import JSON5 from 'json5';
import { restrictToOwnerSync, waitSync } from '../utils/ownerOnlyFile.js';
import { CryptoService } from './CryptoService.js';

const MASTER_KEY_FILENAME = 'master.key';
const MASTER_KEY_FORMAT = /^[0-9a-f]{64}$/;
/** The text CryptoService writes for an encrypted value. */
export const SEALED_VALUE = /enc\([A-Za-z0-9+/]{80,}={0,2}\)/;
const WHOLLY_SEALED = new RegExp(`^${SEALED_VALUE.source}$`);

export function isSealed(value: string): boolean {
  return WHOLLY_SEALED.test(value);
}
/** How long a reader waits for a peer that is still writing the file it created. */
const PEER_WRITE_WAITS_MS: readonly number[] = [20, 50, 100, 200];

export class MasterKeyError extends Error {
  readonly name = 'MasterKeyError';
}

export function masterKeyPathFor(configPath: string): string {
  return path.join(path.dirname(path.resolve(configPath)), MASTER_KEY_FILENAME);
}

/** What versions before the key file derived the master key from. */
export function legacyMasterKeySource(): string {
  return `${os.hostname()}-${os.platform()}-${os.arch()}`;
}

/** Encrypts with the installation's key; reads that key's values and, failing that, the old key's. */
export class InstallationCrypto extends CryptoService {
  private legacy: CryptoService | null = null;

  constructor(key: string, readonly keyPath: string) {
    super(key, { keySourceLabel: keyPath });
  }

  override decrypt(encryptedString: string): string {
    const own = this.tryOwnKey(encryptedString);
    if (own !== null) return own;
    // Neither key: the base class says why, naming the key file.
    return this.tryLegacyKey(encryptedString) ?? super.decrypt(encryptedString);
  }

  /** The value sealed with the installation's key: itself when it already is, null when no key opens it. */
  reseal(encryptedString: string): string | null {
    if (this.tryOwnKey(encryptedString) !== null) return encryptedString;
    const plaintext = this.tryLegacyKey(encryptedString);
    if (plaintext === null) return null;
    const sealed = this.encrypt(plaintext);
    if (this.tryOwnKey(sealed) !== plaintext) throw new Error('A value did not read back after it was encrypted again.');
    return sealed;
  }

  opens(encryptedString: string): boolean {
    return this.tryOwnKey(encryptedString) !== null || this.tryLegacyKey(encryptedString) !== null;
  }

  private tryOwnKey(encryptedString: string): string | null {
    return attempt(() => super.decrypt(encryptedString));
  }

  private tryLegacyKey(encryptedString: string): string | null {
    this.legacy ??= new CryptoService(legacyMasterKeySource());
    const legacy = this.legacy;
    return attempt(() => legacy.decrypt(encryptedString));
  }
}

/** GCM reports a wrong key only by throwing. */
function attempt(decrypt: () => string): string | null {
  try {
    return decrypt();
  } catch {
    return null;
  }
}

/**
 * The installation's crypto, making the key file at the first start. Throws MasterKeyError, with
 * nothing written, when the key cannot open what the config holds.
 * @req SEC-BGSTAB-007 AC-1 AC-5
 */
export function openInstallationCrypto(configPath: string): InstallationCrypto {
  const keyPath = masterKeyPathFor(configPath);
  // Config before key: a peer that moves the config makes the key first, so a config read as moved
  // always finds its key.
  const sealed = sealedAuthValues(configPath);
  let key = readMasterKey(keyPath);
  if (key === null) {
    const legacy = new CryptoService(legacyMasterKeySource());
    if (sealed.some((value) => attempt(() => legacy.decrypt(value)) === null)) {
      throw new MasterKeyError(`The master key file is missing: ${keyPath}. ${describeRecovery(configPath)}`);
    }
    key = createMasterKey(keyPath);
  }
  restrictToOwnerSync(keyPath);
  const installation = new InstallationCrypto(key, keyPath);
  if (sealed.some((value) => !installation.opens(value))) {
    throw new MasterKeyError(`The master key file does not open the values in the config: ${keyPath}. ${describeRecovery(configPath)}`);
  }
  return installation;
}

function describeRecovery(configPath: string): string {
  return `Nothing was changed. Put the master key file that belongs to ${configPath} back, or, if it is lost, `
    + 'set a new auth.password and an empty auth.jwtSecret in that config and start again.';
}

function sealedAuthValues(configPath: string): string[] {
  if (!fs.existsSync(configPath)) return [];
  let auth: { password?: unknown; jwtSecret?: unknown } | undefined;
  try {
    auth = (JSON5.parse(fs.readFileSync(configPath, 'utf-8')) as { auth?: typeof auth } | null)?.auth;
  } catch {
    return []; // the config loader reports a config that does not parse
  }
  return [auth?.password, auth?.jwtSecret].filter((value): value is string => typeof value === 'string' && isSealed(value));
}

/** Null when there is no key file. A file that holds no key is an error, never replaced. */
function readMasterKey(keyPath: string): string | null {
  for (let tries = 0; ; tries += 1) {
    if (!fs.existsSync(keyPath)) return null;
    let content: string;
    try {
      content = fs.readFileSync(keyPath, 'utf-8').trim();
    } catch (error) {
      throw new MasterKeyError(`The master key file cannot be read: ${keyPath} (${(error as Error).message}).`);
    }
    if (MASTER_KEY_FORMAT.test(content)) return content;
    if (tries >= PEER_WRITE_WAITS_MS.length) {
      throw new MasterKeyError(`The master key file is damaged: ${keyPath}. Put a good copy of it back.`);
    }
    waitSync(PEER_WRITE_WAITS_MS[tries]);
  }
}

/**
 * Creates the key file unless a peer did first, and returns the key that is in it. The file appears
 * whole through a hard link, which fails when the name is taken; a rename would replace a peer's key.
 */
function createMasterKey(keyPath: string): string {
  const temp = `${keyPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    const content = `${crypto.randomBytes(32).toString('hex')}\n`;
    writeNewFile(temp, content);
    try {
      fs.linkSync(temp, keyPath);
    } catch (error) {
      // No hard links on this filesystem: create the file itself, still only if the name is free.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') writeNewFile(keyPath, content);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw new MasterKeyError(`The master key file cannot be created: ${keyPath} (${(error as Error).message}).`);
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
  const key = readMasterKey(keyPath);
  if (key === null) throw new MasterKeyError(`The master key file disappeared while it was created: ${keyPath}.`);
  return key;
}

function writeNewFile(file: string, content: string): void {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
