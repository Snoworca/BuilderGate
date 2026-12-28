// FR-MSG-008/009/014 (contract §7): checks the key in a peer-link hello, or its proof (SEC-MSG-003).
// - Through the MCP listener: its address guard (bind and IP list), then messenger keys (which work
//   even when the fixed MCP key is off), then the fixed-key path.
// - Through the dedicated LAN listener (request tagged via: 'lan'): the LAN address whitelist, then
//   messenger keys only. The fixed MCP key is never accepted from the network that way.
// - FR-MCP-016 AC-8: a messenger key that comes through the MCP listener is still accepted in this
//   release, with a warning naming the contact each time; nothing changes the contact's address.
import { acceptedThroughLanListener, type PeerHelloResult } from '../peer/peerLinkManager.js';
import type { MessengerCredential, MessengerKeys } from './keys.js';

export type PeerAuthResult = PeerHelloResult;

const REFUSED: PeerAuthResult = { ok: false, code: 'PEER_AUTH_FAILED' };

// @req FR-MCP-016 AC-8
const logMessengerKeyAtMcpListener = (contact: string): void => {
  console.warn('[Messenger]', JSON.stringify({ event: 'messenger.key_at_mcp_listener', contact }));
};

export function createPeerHelloAuthenticator(deps: {
  keys: Pick<MessengerKeys, 'authenticate' | 'bound'>;
  /** The MCP listener's address guard: a denial code, or null when the address may come in. */
  checkAddress: (request: unknown) => string | null;
  /** The LAN listener's per-connection check (lanListener.ts lanAddressAllowed). */
  lanAddressAllowed?: (remoteAddress: string) => boolean;
  fixedKey: (credential: MessengerCredential, request: unknown) => Promise<PeerAuthResult>;
  /** Called each time a messenger key comes through the MCP listener; logs a warning by default. */
  onMessengerKeyAtMcpListener?: (contact: string) => void;
}): (credential: MessengerCredential, request: unknown, node: string) => Promise<PeerAuthResult> {
  const messengerKey = async (credential: MessengerCredential, node: string): Promise<PeerAuthResult | null> => {
    const auth = deps.keys.authenticate(credential, node);
    if (!auth) return null;
    if (auth.newKeySaved === undefined) return { ok: true, scopes: [...auth.scopes] };
    // @req SEC-MSG-003 AC-6: a key that is offered before it is on disk is lost with a crash, after the other side saved it.
    // Going on with a one-time token would work only until it ends, so its dialer is to try again. A contact made before
    // stays connected with the key it has, and is offered a new one the next time.
    const saved = await auth.newKeySaved;
    if (!saved && !auth.oldKeyStays) return { ok: false, code: 'PEER_KEY_NOT_SAVED' };
    // The contact was removed, or the guest put out, while this waited for the disk.
    if (deps.keys.bound(credential) === null) return null;
    return { ok: true, scopes: [...auth.scopes], ...(saved ? { offersNewKey: true } : {}) };
  };
  return async (credential, request, node) => {
    if (acceptedThroughLanListener(request)) {
      const { remoteAddress } = request;
      const address = typeof remoteAddress === 'string' ? remoteAddress : '';
      if (!deps.lanAddressAllowed?.(address)) return REFUSED;
      return await messengerKey(credential, node) ?? REFUSED;
    }
    if (deps.checkAddress(request) !== null) return REFUSED;
    const viaMessengerKey = await messengerKey(credential, node);
    if (!viaMessengerKey) return deps.fixedKey(credential, request);
    (deps.onMessengerKeyAtMcpListener ?? logMessengerKeyAtMcpListener)(node);
    return viaMessengerKey;
  };
}
