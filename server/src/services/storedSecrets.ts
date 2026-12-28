// SEC-BGSTAB-007, SEC-BGSTAB-013 (#506, #519): moves what an installation stored under the old key to
// its master key, and encrypts a password left readable in the config or its backup. Every file is
// replaced whole and a moved value is left alone, so a start that was cut short is finished by the next.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import JSON5 from 'json5';
import { restrictToOwnerSync, writeOwnerOnlyFileSync } from '../utils/ownerOnlyFile.js';
import type { CryptoService } from './CryptoService.js';
import { SEALED_VALUE, isSealed, type InstallationCrypto } from './masterKey.js';

const EVERY_SEALED_VALUE = new RegExp(SEALED_VALUE, 'g');
/** A comment or a string of a JSON5 text. */
const JSON5_COMMENT_OR_STRING = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g;
/** State files, their backups and the copies kept of damaged ones; not databases or logs. */
const STATE_FILE = /\.(json|secret)(\.|$)/;

export interface StoredSecretFiles {
  configPath: string;
  dataDir: string;
  totpSecretPath?: string;
}

/**
 * Run at every start, before anything reads or writes these files. A file that cannot be rewritten
 * is named and left as it was: its values still open with the old key.
 * @req SEC-BGSTAB-007 AC-2 AC-3 AC-4
 */
export function protectStoredSecrets(files: StoredSecretFiles, crypto: InstallationCrypto): void {
  eachWithWarning([files.configPath], (file) => protectConfigFiles(file, crypto));
  warnOfPasswordLeftReadable([files.configPath, `${files.configPath}.bak`], crypto);
  eachWithWarning(installationStateFiles(files), (file) => {
    resealFile(file, crypto);
    restrictToOwnerSync(file);
  });
}

/**
 * The config and its backup. The backup is first, so the config is never the only copy without a
 * plaintext password.
 * @req SEC-BGSTAB-013 AC-1 AC-2 AC-3
 */
export function protectConfigFiles(configPath: string, crypto: InstallationCrypto): void {
  const backupPath = `${configPath}.bak`;
  eachWithWarning(fs.existsSync(backupPath) ? [backupPath] : [], (file) => {
    resealFile(file, crypto);
    encryptPlaintextPassword(file, crypto);
  });
  resealFile(configPath, crypto);
  if (encryptPlaintextPassword(configPath, crypto, fs.existsSync(backupPath) ? null : backupPath)) {
    console.log('[Config] auth.password encrypted');
  }
  for (const file of [configPath, backupPath]) restrictToOwnerSync(file);
}

/** True when auth.password of this config text is neither empty nor encrypted. */
export function hasPlaintextPassword(rawConfig: unknown): boolean {
  const password = (rawConfig as { auth?: { password?: unknown } } | null)?.auth?.password;
  return typeof password === 'string' && password !== '' && !isSealed(password);
}

/** Writes the encrypted text to newBackupPath first, when given. False when there is nothing to encrypt. */
function encryptPlaintextPassword(file: string, crypto: CryptoService, newBackupPath: string | null = null): boolean {
  const content = fs.readFileSync(file, 'utf-8');
  const parsed = JSON5.parse(content) as { auth: { password: string } };
  if (!hasPlaintextPassword(parsed)) return false;
  const protectedContent = replacePassword(content, parsed, crypto.encrypt(parsed.auth.password));
  if (newBackupPath !== null) {
    writeOwnerOnlyFileSync(newBackupPath, protectedContent);
    console.log('[Config] Backup created:', newBackupPath);
  }
  writeOwnerOnlyFileSync(file, protectedContent);
  return true;
}

/**
 * The text with only the auth.password string replaced. Which string that is, is decided by parsing
 * the result, not by the layout of the file.
 */
function replacePassword(content: string, parsed: { auth: { password: string } }, sealed: string): string {
  const expected = { ...parsed, auth: { ...parsed.auth, password: sealed } };
  for (const match of content.matchAll(JSON5_COMMENT_OR_STRING)) {
    const token = match[0];
    if (token.startsWith('/') || JSON5.parse(token) !== parsed.auth.password) continue;
    const candidate = `${content.slice(0, match.index)}${token[0]}${sealed}${token[0]}${content.slice(match.index + token.length)}`;
    // The same string as a key or in another setting gives a different config, or none.
    if (parsesTo(candidate, expected)) return candidate;
  }
  throw new Error('auth.password could not be located in the config text, so it was not encrypted.');
}

function parsesTo(content: string, expected: unknown): boolean {
  try {
    return isDeepStrictEqual(JSON5.parse(content), expected);
  } catch {
    return false;
  }
}

/**
 * Names each config file where a comment or a repeated password entry still holds the password in
 * use there or in the other file. Those are the user's text, so they are not changed.
 * @req SEC-BGSTAB-013 AC-4
 */
function warnOfPasswordLeftReadable(files: string[], crypto: InstallationCrypto): void {
  const contents = files.map(readTextIfPossible);
  const passwords = contents.map((content) => sealedPasswordOf(content, crypto)).filter((password) => password !== null);
  files.forEach((file, index) => {
    if (!passwords.some((password) => holdsReadable(contents[index], password))) return;
    console.warn(`[Config] ${file} still holds the password as readable text, in a comment or a second password entry. BuilderGate does not change those; remove it from the file.`);
  });
}

/** Empty for a missing file, and for one that cannot be read, which protectConfigFiles has said. */
function readTextIfPossible(file: string): string {
  try {
    return fs.readFileSync(file, 'utf-8');
  } catch {
    return '';
  }
}

/** The password behind auth.password; null without one. */
function sealedPasswordOf(content: string, crypto: InstallationCrypto): string | null {
  try {
    const password = (JSON5.parse(content) as { auth?: { password?: unknown } } | null)?.auth?.password;
    return typeof password === 'string' && isSealed(password) ? crypto.decrypt(password) : null;
  } catch {
    return null; // a file that does not parse, or a value no key opens: protectConfigFiles has said so
  }
}

const AFTER_PASSWORD_KEY = /password['"]?\s*:\s*$/;
const ABOUT_A_PASSWORD = /pass|\bpw\b|비밀번호|암호/i;

function holdsReadable(content: string, password: string): boolean {
  for (const match of content.matchAll(JSON5_COMMENT_OR_STRING)) {
    const token = match[0];
    if (token.startsWith('/')) {
      if (token.split('\n').some((line) => commentNames(line, password))) return true;
    } else if (AFTER_PASSWORD_KEY.test(content.slice(0, match.index)) && JSON5.parse(token) === password) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a comment line writes the password as a word of its own. A short or plain word turns up
 * in comments by chance, so it counts only on a line that speaks of a password.
 */
function commentNames(line: string, password: string): boolean {
  const pieces = line.split(password);
  const standsAlone = pieces.slice(1).some((after, index) => !/[\p{L}\p{N}_]$/u.test(pieces[index]) && !/^[\p{L}\p{N}_]/u.test(after));
  if (!standsAlone) return false;
  return (password.length >= 8 && /\P{L}/u.test(password)) || ABOUT_A_PASSWORD.test(pieces.join(' '));
}

/** Seals every enc(...) value of a file with the installation's key; the other bytes stay. */
function resealFile(file: string, crypto: InstallationCrypto): void {
  // latin1 maps bytes one to one, so text in any encoding survives.
  const content = fs.readFileSync(file, 'latin1');
  let unopened = 0;
  const resealed = content.replace(EVERY_SEALED_VALUE, (value) => {
    const next = crypto.reseal(value);
    if (next === null) unopened += 1;
    return next ?? value;
  });
  if (resealed !== content) {
    writeOwnerOnlyFileSync(file, Buffer.from(resealed, 'latin1'));
    console.log(`[Crypto] Moved the stored secrets of ${file} to the master key`);
  }
  if (unopened > 0) {
    console.warn(`[Crypto] ${file} holds ${unopened} encrypted value(s) that the master key in ${crypto.keyPath} does not open. They were left as they are; they come from another installation or an earlier master key.`);
  }
}

/**
 * The state files under the config's folder. Files elsewhere belong to whatever installation has its
 * config there, and moving them to this key would lock that one out; they still open with the old key.
 */
function installationStateFiles({ configPath, dataDir, totpSecretPath }: StoredSecretFiles): string[] {
  const root = path.dirname(path.resolve(configPath));
  const inData = fs.existsSync(dataDir)
    ? fs.readdirSync(dataDir).filter((name) => STATE_FILE.test(name)).map((name) => path.resolve(dataDir, name))
    : [];
  const all = new Set(inData);
  if (totpSecretPath !== undefined && fs.existsSync(totpSecretPath)) all.add(path.resolve(totpSecretPath));
  return [...all].filter((file) => {
    const relative = path.relative(root, file);
    const inside = !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
    if (!inside) console.warn(`[Crypto] ${file} is outside ${root}, the folder of this config. Its stored secrets were not moved to this installation's master key.`);
    return inside;
  });
}

function eachWithWarning(files: string[], protect: (file: string) => void): void {
  for (const file of files) {
    try {
      protect(file);
    } catch (error) {
      console.warn(`[Crypto] Could not protect the stored secrets of ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
