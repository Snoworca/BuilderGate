// SEC-BGSTAB-007, SEC-BGSTAB-013 (#506, #519): moves what an installation stored under the old key to
// its master key, and encrypts a password left readable in the config or its backup. Every file is
// replaced whole and a moved value is left alone, so a start that was cut short is finished by the next.
import { isUtf8 } from 'node:buffer';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import JSON5 from 'json5';
import { json5Members, removeJson5Member, setJson5Value } from '../utils/json5Text.js';
import { removeAbandonedTempFilesSync, restrictToOwnerSync, writeOwnerOnlyFileSync } from '../utils/ownerOnlyFile.js';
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
 * is named and left as it was: its values still open with the old key. True when the config's auth
 * block was put back together, so an auth read before this call is out of date.
 * @req SEC-BGSTAB-007 AC-2 AC-3 AC-4
 */
export function protectStoredSecrets(files: StoredSecretFiles, crypto: InstallationCrypto): boolean {
  const configFiles = [files.configPath, `${files.configPath}.bak`];
  let authRestored = false;
  eachWithWarning([files.configPath], (file) => { authRestored = protectConfigFiles(file, crypto); });
  eachWithWarning(configFiles, (file) => {
    if (!fs.existsSync(file) || readJson5TextIfPossible(file) !== '') removeAbandonedTempFilesSync(file);
  });
  warnOfPasswordLeftReadable(configFiles, crypto);
  eachWithWarning(installationStateFiles(files), (file) => {
    const { text, moved } = resealText(fs.readFileSync(file, 'latin1'), file, crypto); // latin1 maps bytes one to one, so text in any encoding survives
    if (moved) writeProtected(file, Buffer.from(text, 'latin1'), moved);
    restrictToOwnerSync(file);
  });
  return authRestored;
}

/**
 * The config and its backup. The backup is first, so the config is never the only copy without a
 * plaintext password. True when the config's auth block was put back together.
 * @req SEC-BGSTAB-013 AC-1 AC-2 AC-3
 */
export function protectConfigFiles(configPath: string, crypto: InstallationCrypto): boolean {
  const backupPath = `${configPath}.bak`;
  const hasBackup = fs.existsSync(backupPath);
  eachWithWarning(hasBackup ? [backupPath] : [], (file) => {
    const backup = protectedConfig(file, crypto);
    if (backup.changed) writeProtected(file, backup.content, backup.moved);
  });
  const config = protectedConfig(configPath, crypto);
  if (config.passwordSealed && !hasBackup) {
    writeOwnerOnlyFileSync(backupPath, config.content);
    console.log('[Config] Backup created:', backupPath);
  }
  if (config.changed) writeProtected(configPath, config.content, config.moved);
  if (config.passwordSealed) console.log('[Config] auth.password encrypted');
  if (config.authRestored) console.log(`[Config] ${configPath} had a second auth block that hid the password. The two are one block again.`);
  for (const file of [configPath, backupPath]) restrictToOwnerSync(file);
  return config.authRestored;
}

function writeProtected(file: string, content: Buffer, moved: boolean): void {
  writeOwnerOnlyFileSync(file, content);
  if (moved) console.log(`[Crypto] Moved the stored secrets of ${file} to the master key`);
}

/** True when auth.password of this config text is neither empty nor encrypted. */
export function hasPlaintextPassword(rawConfig: unknown): boolean {
  return isPlaintext((rawConfig as RawConfig | null)?.auth?.password);
}

interface RawConfig { auth?: { password?: unknown; jwtSecret?: unknown } }

const isPlaintext = (password: unknown): password is string => typeof password === 'string' && password !== '' && !isSealed(password);

interface ProtectedConfig {
  content: Buffer;
  changed: boolean;
  /** Values were moved from the old key. */
  moved: boolean;
  passwordSealed: boolean;
  authRestored: boolean;
}

/**
 * What a config file has to hold, made in memory: only text without a plaintext password reaches the
 * disk, and it is written once.
 * @req SEC-BGSTAB-013 AC-1 AC-2
 */
function protectedConfig(file: string, crypto: InstallationCrypto): ProtectedConfig {
  const bytes = fs.readFileSync(file);
  const encoding = isUtf8(bytes) ? 'utf8' : 'latin1';
  const original = bytes.toString(encoding);
  const { text, moved } = resealText(original, file, crypto);
  const whole = parseOrSayWhy(text, file) !== null;
  const joined = whole ? joinAuthBlocks(text) : text;
  const sealed = whole ? sealPasswords(joined, crypto) : joined;
  return { content: Buffer.from(sealed, encoding), changed: sealed !== original, moved, passwordSealed: sealed !== joined, authRestored: joined !== text };
}

/** @req SEC-BGSTAB-013 AC-2: a broken file is said to be broken, by the place; its text may be the password. */
function parseOrSayWhy(text: string, file: string): RawConfig | null {
  try {
    return JSON5.parse<RawConfig | null>(text) ?? {};
  } catch (error) {
    const { lineNumber, columnNumber } = error as { lineNumber?: number; columnNumber?: number };
    console.warn(`[Config] ${file} is not valid JSON5 (line ${lineNumber}, column ${columnNumber}). A password in it could not be encrypted and may be readable. Correct the file, or delete it if you do not need it.`);
    return null;
  }
}

/** The auth blocks of a config text: JSON5 reads the last, and a password in an earlier one is hidden. */
function authBlocks(text: string): Array<{ start: number; end: number }> {
  return json5Members(text)
    .filter(({ key, valueStart }) => key === 'auth' && text[valueStart] === '{')
    .map(({ valueStart, valueEnd }) => ({ start: valueStart, end: valueEnd }));
}

/**
 * Up to 0.17.0 a session secret saved into a config with its auth block on one line went into a second
 * block, which hid the password. That secret goes back into the first block. Two blocks that may be
 * someone's own, or an auth in use that has a password, stay two.
 * @req SEC-BGSTAB-013 AC-5
 */
function joinAuthBlocks(text: string): string {
  const members = json5Members(text).filter(({ key }) => key === 'auth');
  const blocks = authBlocks(text);
  if (members.length !== 2 || blocks.length !== 2) return text;
  const [hidden, added] = blocks.map(({ start, end }) => JSON5.parse<Record<string, unknown>>(text.slice(start, end)));
  const onlyTheSecret = isDeepStrictEqual(Object.keys(added), ['jwtSecret']) && typeof added.jwtSecret === 'string' && added.jwtSecret !== '';
  if (!onlyTheSecret || typeof hidden.password !== 'string' || hidden.password === '' || (hidden.jwtSecret ?? '') !== '') return text;
  const joined = setJson5Value(removeJson5Member(text, members[1]), ['auth', 'jwtSecret'], JSON.stringify(added.jwtSecret));
  const expected = { ...JSON5.parse<RawConfig>(text), auth: { ...hidden, jwtSecret: added.jwtSecret } };
  return parsesTo(joined, expected) ? joined : text;
}

/** The text with the password string of each auth block encrypted, also of one that is hidden. */
function sealPasswords(text: string, crypto: InstallationCrypto): string {
  let sealed = text;
  for (const { start } of authBlocks(text).reverse()) {
    const member = json5Members(sealed, start).filter(({ key }) => key === 'password').at(-1);
    if (member === undefined) continue;
    const token = sealed.slice(member.valueStart, member.valueEnd);
    const password = JSON5.parse<unknown>(token);
    if (isPlaintext(password)) sealed = `${sealed.slice(0, member.valueStart)}${token[0]}${crypto.encrypt(password)}${token[0]}${sealed.slice(member.valueEnd)}`;
  }
  if (hasPlaintextPassword(JSON5.parse(sealed))) throw new Error('auth.password could not be located in the config text, so it was not encrypted.');
  return sealed;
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
  const contents = files.map(readJson5TextIfPossible);
  const passwords = contents.map((content) => sealedPasswordOf(content, crypto)).filter((password) => password !== null);
  files.forEach((file, index) => {
    if (!passwords.some((password) => holdsReadable(contents[index], password))) return;
    console.warn(`[Config] ${file} still holds the password as readable text, in a comment or a second password entry. BuilderGate does not change those; remove it from the file.`);
  });
}

/** Empty for a missing file, and for one that cannot be read or does not parse, which protectConfigFiles has said. */
function readJson5TextIfPossible(file: string): string {
  try {
    const content = fs.readFileSync(file, 'utf-8');
    JSON5.parse(content);
    return content;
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

/** Seals every enc(...) value of a text with the installation's key. */
function resealText(content: string, file: string, crypto: InstallationCrypto): { text: string; moved: boolean } {
  let unopened = 0;
  const text = content.replace(EVERY_SEALED_VALUE, (value) => {
    const next = crypto.reseal(value);
    if (next === null) unopened += 1;
    return next ?? value;
  });
  if (unopened > 0) {
    console.warn(`[Crypto] ${file} holds ${unopened} encrypted value(s) that the master key in ${crypto.keyPath} does not open. They were left as they are; they come from another installation or an earlier master key.`);
  }
  return { text, moved: text !== content };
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
