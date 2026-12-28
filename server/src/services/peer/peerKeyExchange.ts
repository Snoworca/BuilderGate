// SEC-MSG-003 (#509): how two servers prove and hand over a key without putting it on the network, which may be plain
// HTTP (#270). Only node:crypto primitives: X25519, HKDF-SHA256, HMAC-SHA256 and AES-256-GCM.
//
// Hello of a peer link. The acceptor's challenge (a nonce and a one-time public key) goes out on the upgrade response, so
// an older dialer ignores it and an older acceptor sends none:
//   acceptor -> dialer   challenge: nonceA, kxA
//   dialer -> acceptor   hello: nonce, kx, proof = HMAC(SHA-256(key), 'dialer', every value above, node, epoch, heartbeatMs)
//   acceptor -> dialer   welcome: proof = HMAC(SHA-256(key), 'acceptor', the same values, its own node, epoch, heartbeatMs)
// Both then hold a link cipher made from the X25519 secret and SHA-256(key); it seals the keys sent inside the link.
// The welcome may also offer a new key, which both sides make from the same values and neither sends. It takes the place of
// a one-time token, which may have been read on its way to the dialer.
//
// What this does not do: someone who can change the traffic can still take over a connection after the hello, or a contact
// while it is being made. That needs https. And SHA-256(key) is all a proof needs, so whoever reads keys.json can make one.
import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual,
} from 'node:crypto';

const HELLO_LABEL = 'buildergate-peer-hello-1';
const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const NONCE_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** A one-time X25519 key pair. */
export interface KeyExchange {
  publicKey: string;
  /** The secret shared with the owner of that public key; undefined when it is not a usable one. */
  sharedSecret(remotePublicKey: unknown): Buffer | undefined;
}

export function createKeyExchange(): KeyExchange {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  return {
    publicKey: publicKey.export({ format: 'jwk' }).x!,
    sharedSecret: (remotePublicKey) => {
      if (typeof remotePublicKey !== 'string' || !PUBLIC_KEY_PATTERN.test(remotePublicKey)) return undefined;
      try {
        return diffieHellman({ privateKey, publicKey: createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: remotePublicKey }, format: 'jwk' }) });
      } catch {
        // OpenSSL refuses a point that would give a predictable secret; only trying it tells.
        return undefined;
      }
    },
  };
}

export function deriveKey(secret: Buffer, ...info: string[]): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), JSON.stringify(info), 32));
}

export function macOf(key: Buffer, ...parts: Array<string | number>): string {
  return createHmac('sha256', key).update(JSON.stringify(parts)).digest('base64url');
}

export function sameMac(expected: string, given: unknown): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** AES-256-GCM as base64url(iv + tag + data); `context` is authenticated, so a sealed text cannot be moved elsewhere. */
export function sealText(key: Buffer, text: string, context: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(context));
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}

/** The text, or undefined when it was not sealed with this key for this context. */
export function openText(key: Buffer, sealed: unknown, context: string): string | undefined {
  if (typeof sealed !== 'string') return undefined;
  const bytes = Buffer.from(sealed, 'base64url');
  if (bytes.length < IV_BYTES + TAG_BYTES) return undefined;
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES })
    .setAAD(Buffer.from(context))
    .setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  try {
    return Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
  } catch {
    // final() reports a failed tag only by throwing.
    return undefined;
  }
}

/** What a server keeps of a key it issued, and what a proof is made with: its SHA-256. */
export function peerKeyHash(key: string): Buffer {
  return createHash('sha256').update(key, 'utf8').digest();
}

// ---------------------------------------------------------------------------------------------
// Hello

/** What each side says about itself in hello and welcome; the proofs cover it. */
export interface PeerFacts {
  node: string;
  epoch: string;
  heartbeatMs: number;
}

/** A dialer's proof that it holds a key, checked against the key hashes this server keeps. */
export interface PeerKeyProof {
  matches(keyHash: Buffer): boolean;
}

/** The proof of a hello, which can also replace the key it proved. */
export interface PeerHelloProof extends PeerKeyProof {
  /** @req SEC-MSG-003 AC-6: the hash of the key this connection makes to follow the one that matched. */
  newKeyHash(): Buffer;
}

/** Seals what this side sends over one connection and opens what the other side sent. */
export interface LinkCipher {
  seal(text: string, context: string): string;
  open(sealed: unknown, context: string): string | undefined;
}

export interface PeerChallenge {
  /** What the dialer is given; it holds no secret. */
  text: string;
  nonce: string;
  exchange: KeyExchange;
}

export function createPeerChallenge(): PeerChallenge {
  const nonce = randomBytes(NONCE_BYTES).toString('base64url');
  const exchange = createKeyExchange();
  return { text: `${nonce}.${exchange.publicKey}`, nonce, exchange };
}

function transcriptOf(challengeText: string, nonce: string, kx: string, dialer: PeerFacts): string {
  return JSON.stringify([HELLO_LABEL, challengeText, nonce, kx, dialer.node, dialer.epoch, dialer.heartbeatMs]);
}

const dialerProof = (keyHash: Buffer, transcript: string) => macOf(keyHash, 'dialer', transcript);
const acceptorProof = (keyHash: Buffer, transcript: string, acceptor: PeerFacts, offersNewKey: boolean) =>
  macOf(keyHash, 'acceptor', transcript, acceptor.node, acceptor.epoch, acceptor.heartbeatMs, offersNewKey ? 1 : 0);
/** Knowing the old key is not enough to make it: it takes the X25519 secret of this connection. */
const newKeyOf = (shared: Buffer, keyHash: Buffer, transcript: string) =>
  deriveKey(Buffer.concat([shared, keyHash]), 'new-key', transcript).toString('base64url');

function linkCipher(shared: Buffer, keyHash: Buffer, transcript: string, role: 'dialer' | 'acceptor'): LinkCipher {
  const secret = Buffer.concat([shared, keyHash]);
  const outgoing = deriveKey(secret, 'seal', role, transcript);
  const incoming = deriveKey(secret, 'seal', role === 'dialer' ? 'acceptor' : 'dialer', transcript);
  return {
    seal: (text, context) => sealText(outgoing, text, context),
    open: (sealed, context) => openText(incoming, sealed, context),
  };
}

/** The dialer's side: the hello fields that answer a challenge, and the check of the welcome. Undefined for a malformed challenge. */
export function answerPeerChallenge(challengeText: string, key: string, dialer: PeerFacts): {
  fields: { nonce: string; kx: string; proof: string };
  /** The link cipher, and the new key when one is offered, if the acceptor proved it knows the key too. */
  confirm(acceptor: PeerFacts, proof: unknown, offersNewKey: boolean): { cipher: LinkCipher; newKey?: string } | undefined;
} | undefined {
  const [remoteNonce, remoteKey, ...rest] = challengeText.split('.');
  if (rest.length > 0 || !remoteNonce || !NONCE_PATTERN.test(remoteNonce)) return undefined;
  const exchange = createKeyExchange();
  const shared = exchange.sharedSecret(remoteKey);
  if (!shared) return undefined;
  const nonce = randomBytes(NONCE_BYTES).toString('base64url');
  const keyHash = peerKeyHash(key);
  const transcript = transcriptOf(challengeText, nonce, exchange.publicKey, dialer);
  return {
    fields: { nonce, kx: exchange.publicKey, proof: dialerProof(keyHash, transcript) },
    confirm: (acceptor, proof, offersNewKey) => {
      if (!sameMac(acceptorProof(keyHash, transcript, acceptor, offersNewKey), proof)) return undefined;
      return { cipher: linkCipher(shared, keyHash, transcript, 'dialer'), ...(offersNewKey ? { newKey: newKeyOf(shared, keyHash, transcript) } : {}) };
    },
  };
}

/** The acceptor's side: the proof a hello carries, and the welcome for the key it was found to match. Undefined for a malformed hello. */
export function readHelloProof(challenge: PeerChallenge, hello: Record<string, unknown>, dialer: PeerFacts): {
  proof: PeerHelloProof;
  /** Undefined while no key matched. */
  welcome(acceptor: PeerFacts, offersNewKey: boolean): { proof: string; cipher: LinkCipher } | undefined;
} | undefined {
  const { nonce, kx } = hello;
  if (typeof nonce !== 'string' || !NONCE_PATTERN.test(nonce) || typeof hello.proof !== 'string') return undefined;
  const shared = challenge.exchange.sharedSecret(kx);
  if (!shared) return undefined;
  const transcript = transcriptOf(challenge.text, nonce, kx as string, dialer);
  let matched: Buffer | undefined;
  return {
    proof: {
      matches: (keyHash) => {
        const matches = sameMac(dialerProof(keyHash, transcript), hello.proof);
        if (matches) matched = keyHash;
        return matches;
      },
      newKeyHash: () => {
        if (!matched) throw new Error('newKeyHash() before a key matched');
        return peerKeyHash(newKeyOf(shared, matched, transcript));
      },
    },
    welcome: (acceptor, offersNewKey) => (matched
      ? { proof: acceptorProof(matched, transcript, acceptor, offersNewKey), cipher: linkCipher(shared, matched, transcript, 'acceptor') }
      : undefined),
  };
}

// ---------------------------------------------------------------------------------------------
// Keys inside a call

/** Fields that carry a key or a one-time token that turns into one, whatever object they are in. */
const SECRET_FIELDS: ReadonlySet<string> = new Set(['key', 'token']);
/** A messenger connection or invite code carries such a token; any other `code` is a result code. */
const MESSENGER_CODE_PATTERN = /^bg[ci]1\./u;

const isSecret = (field: string, value: unknown) =>
  typeof value === 'string' && value !== '' && (SECRET_FIELDS.has(field) || (field === 'code' && MESSENGER_CODE_PATTERN.test(value)));

/** Field names, or indexes of a list as text. */
type SecretPath = string[];

/** `payload` with each key taken out, and the keys sealed apart; no `sealed` when it carries none. */
export function sealSecrets(cipher: LinkCipher, payload: unknown, context: string): { payload: unknown; sealed?: string } {
  const secrets: Array<[SecretPath, string]> = [];
  const collect = (value: unknown, at: SecretPath): void => {
    if (value === null || typeof value !== 'object') return;
    for (const [field, entry] of Object.entries(value)) {
      if (isSecret(field, entry)) secrets.push([[...at, field], entry as string]);
      else collect(entry, [...at, field]);
    }
  };
  collect(payload, []);
  if (secrets.length === 0) return { payload };
  const stripped = JSON.parse(JSON.stringify(payload)) as unknown;
  for (const [at] of secrets) setAt(stripped, at, '');
  return { payload: stripped, sealed: cipher.seal(JSON.stringify(secrets), context) };
}

/** Puts the sealed keys back into `payload` (parsed JSON, changed in place); false when they cannot be read. */
export function openSecrets(cipher: LinkCipher, payload: unknown, sealed: unknown, context: string): boolean {
  const text = cipher.open(sealed, context);
  const secrets = text === undefined ? undefined : parseSecrets(text);
  return secrets !== undefined && secrets.every(([at, secret]) => setAt(payload, at, secret));
}

/** Sets a field that is there already; false when it is not. */
function setAt(payload: unknown, at: SecretPath, value: string): boolean {
  let holder: unknown = payload;
  for (const step of at.slice(0, -1)) holder = ownValue(holder, step);
  const field = at.at(-1)!;
  if (typeof ownValue(holder, field) !== 'string') return false;
  (holder as Record<string, unknown>)[field] = value;
  return true;
}

function ownValue(holder: unknown, field: string): unknown {
  return holder !== null && typeof holder === 'object' && Object.hasOwn(holder, field) ? (holder as Record<string, unknown>)[field] : undefined;
}

function parseSecrets(text: string): Array<[SecretPath, string]> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const isPath = (at: unknown) => Array.isArray(at) && at.length > 0 && at.every((step) => typeof step === 'string');
  const isEntry = (entry: unknown) => Array.isArray(entry) && isPath(entry[0]) && typeof entry[1] === 'string';
  return Array.isArray(value) && value.every(isEntry) ? value as Array<[SecretPath, string]> : undefined;
}
