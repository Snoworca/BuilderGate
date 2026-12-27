// SEC-MSG-003 (#509): the key exchange of an add-by-address contact request (contacts.ts). Requester and receiver each send a
// one-time X25519 public key; the secret they share proves the requester's polls and seals the contact key that comes back.
import { createKeyExchange, deriveKey, macOf, openText, sameMac, sealText } from '../peer/peerKeyExchange.js';

/** The header a poll proves itself with, so nothing secret is in its address. */
export const CONTACT_PROOF_HEADER = 'X-BuilderGate-Contact-Proof';

const LABEL = 'buildergate-contact-request-1';

/** What both sides know of a request; the shared secret holds for exactly this request. */
export interface ContactExchangeFacts {
  id: string;
  fromNode: string;
}

const rootOf = (shared: Buffer, requesterKey: string, receiverKey: string, facts: ContactExchangeFacts) =>
  deriveKey(shared, LABEL, requesterKey, receiverKey, facts.id, facts.fromNode).toString('base64url');

/** The requester's side; `finish` answers undefined when the receiver sent no usable public key. */
export function startContactExchange(): { publicKey: string; finish(receiverKey: unknown, facts: ContactExchangeFacts): string | undefined } {
  const exchange = createKeyExchange();
  return {
    publicKey: exchange.publicKey,
    finish: (receiverKey, facts) => {
      const shared = exchange.sharedSecret(receiverKey);
      return shared && rootOf(shared, exchange.publicKey, receiverKey as string, facts);
    },
  };
}

/** The receiver's side; undefined when the requester sent no usable public key. */
export function joinContactExchange(requesterKey: unknown, facts: ContactExchangeFacts): { publicKey: string; root: string } | undefined {
  const exchange = createKeyExchange();
  const shared = exchange.sharedSecret(requesterKey);
  return shared && { publicKey: exchange.publicKey, root: rootOf(shared, requesterKey as string, exchange.publicKey, facts) };
}

const partOf = (root: string, use: 'poll' | 'key') => deriveKey(Buffer.from(root, 'base64url'), LABEL, use);

/** `turn` grows with each poll, so one read off the network is not taken again. */
export function pollProof(root: string, id: string, turn: number): string {
  return `${turn}.${macOf(partOf(root, 'poll'), id, turn)}`;
}

/** The turn of a genuine poll; undefined for any other. */
export function pollTurn(root: string, id: string, proof: string | undefined): number | undefined {
  const [turnText = '', mac] = (proof ?? '').split('.');
  if (!/^\d{1,15}$/u.test(turnText)) return undefined;
  const turn = Number(turnText);
  return sameMac(macOf(partOf(root, 'poll'), id, turn), mac) ? turn : undefined;
}

export const sealContactKey = (root: string, id: string, key: string): string => sealText(partOf(root, 'key'), key, id);
export const openContactKey = (root: string, id: string, sealed: unknown): string | undefined => openText(partOf(root, 'key'), sealed, id);
