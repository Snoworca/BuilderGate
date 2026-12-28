// FR-MCP-016 (#233): the WebSocket transport of the MCP peer link. The dialer side opens
// wss://.../mcp/peer and checks the certificate fingerprint before anything is sent; the
// acceptor side takes upgrades on the MCP listener. The protocol itself is peerLinkManager.ts.
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import WebSocket, { WebSocketServer } from 'ws';
import type { PeerDialHandlers, PeerLinkManager, PeerSocket } from './peerLinkManager.js';
import { parseRequestUrl } from '../../utils/requestUrl.js';
import { refuseUpgrade } from '../../ws/upgradeDispatch.js';
import type { PeerChallenge } from './peerKeyExchange.js';
import { isAllowedPeerUrl, normalizeFingerprint, type PeerLinkEntry } from './peerLinkSettings.js';

export const PEER_LINK_PATH = '/mcp/peer';
/** SEC-MSG-003: the upgrade response carries the acceptor's challenge here; an older dialer ignores it. */
const PEER_CHALLENGE_HEADER = 'X-BuilderGate-Peer-Challenge';
/** FR-MCP-016 AC-7. */
export const PEER_MAX_FRAME_BYTES = 1024 * 1024;
/** @req SEC-MSG-004 AC-2: connections of one listener whose hello is not accepted yet, together and from one address. */
export const PEER_MAX_UNAUTHENTICATED = 64;
export const PEER_MAX_UNAUTHENTICATED_PER_ADDRESS = 8;
/** @req SEC-MSG-004 AC-3: a hello takes a few hundred bytes. */
const PEER_MAX_UNAUTHENTICATED_BYTES = 4 * 1024;
/** @req SEC-MSG-004 AC-2: how long such a connection may take to answer a close; ws itself would wait 30 seconds. */
const UNAUTHENTICATED_CLOSE_MS = 1_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;

/**
 * FR-MCP-016 AC-1/AC-2, FR-MCP-024 AC-3/AC-4: opens the link. Ordinary CA verification is off; the
 * certificate is judged on the upgrade response, before onOpen -- so before hello carries the key.
 * A pinned link is closed when the certificate differs; an unpinned one reports the certificate
 * through onCertificate so it is remembered (trust on first use). Throws PEER_URL_NOT_ALLOWED for
 * a scheme other than ws:// or wss:// (FR-MCP-027).
 */
export function dialPeerWebSocket(link: PeerLinkEntry, handlers: PeerDialHandlers): PeerSocket {
  if (!isAllowedPeerUrl(link.url)) {
    throw new Error('PEER_URL_NOT_ALLOWED');
  }
  const pinned = link.tlsFingerprintSha256;
  const ws = new WebSocket(link.url, {
    maxPayload: PEER_MAX_FRAME_BYTES,
    handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    rejectUnauthorized: false,
  });
  let reported = false;
  let challenge: string | undefined;
  let lastError: string | undefined;
  const reportClose = (reason: string) => {
    if (reported) return;
    reported = true;
    handlers.onClose(reason);
  };
  ws.on('upgrade', (response) => {
    challenge = response.headers[PEER_CHALLENGE_HEADER.toLowerCase()] as string | undefined;
    const socket = response.socket as Partial<TLSSocket>;
    if (typeof socket.getPeerCertificate !== 'function') return; // ws:// to loopback: no certificate
    const presentedRaw = socket.getPeerCertificate()?.fingerprint256;
    const presented = presentedRaw ? normalizeFingerprint(presentedRaw) : undefined;
    if (!presented || (pinned !== undefined && presented !== pinned)) {
      reportClose('PEER_TLS_FINGERPRINT_MISMATCH');
      ws.terminate();
      return;
    }
    if (pinned === undefined) handlers.onCertificate?.(presented);
  });
  // FR-MSG-008 AC-16: the other PC's allow list answers the upgrade with 403; that refusal gets a code
  // of its own. Any other status keeps the reason ws would give.
  ws.on('unexpected-response', (_request, response) => {
    reportClose(response.statusCode === 403 ? 'LAN_ADDRESS_DENIED' : `Unexpected server response: ${response.statusCode}`);
    ws.terminate();
  });
  ws.on('open', () => {
    if (!reported) handlers.onOpen(challenge);
  });
  ws.on('message', (data, isBinary) => {
    if (!reported) handlers.onText(isBinary ? '' : String(data));
  });
  ws.on('error', (error) => {
    lastError = (error as NodeJS.ErrnoException).code ?? error.message;
  });
  ws.on('close', (code) => reportClose(lastError ?? `closed ${code}`));
  return {
    send: (text) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(text);
    },
    close: () => {
      reported = true;
      ws.close();
    },
  };
}

/**
 * FR-MCP-027 AC-3 (supersedes FR-MCP-016 AC-5, user decision 2026-11-16): a plain-HTTP MCP listener
 * takes links from any address. The hello that follows is checked like any MCP request -- the IP
 * allowlist and the key (index.ts createPeerHelloAuthenticator).
 */
export function peerUpgradeAllowed(_transportSecurity: string, _remoteAddress: string): boolean {
  return true;
}

/**
 * The acceptor side: returns an upgrade handler for the MCP listener. It answers true when it took
 * the request (the peer path), false for any other path so the caller can refuse it.
 */
export function createPeerUpgradeHandler(options: {
  manager: Pick<PeerLinkManager, 'accept'> & Partial<Pick<PeerLinkManager, 'createChallenge'>>;
  isAllowed: (request: IncomingMessage) => boolean;
}): (request: IncomingMessage, socket: Duplex, head: Buffer) => boolean {
  const wss = new WebSocketServer({ noServer: true, maxPayload: PEER_MAX_FRAME_BYTES });
  const challenges = new WeakMap<IncomingMessage, PeerChallenge>();
  // @req SEC-MSG-003 AC-1
  wss.on('headers', (headers, request) => {
    const challenge = challenges.get(request);
    if (challenge) headers.push(`${PEER_CHALLENGE_HEADER}: ${challenge.text}`);
  });
  /** The addresses of the connections whose hello is not accepted yet, one entry per connection. */
  const unauthenticated = new Map<symbol, string>();
  const isFull = (address: string) =>
    unauthenticated.size >= PEER_MAX_UNAUTHENTICATED
    || [...unauthenticated.values()].filter((other) => other === address).length >= PEER_MAX_UNAUTHENTICATED_PER_ADDRESS;
  return (request, socket, head) => {
    // @req SEC-BGSTAB-002 AC-2: the address is judged before anything the requester wrote is read.
    if (!options.isAllowed(request)) {
      refuseUpgrade(socket, '403 Forbidden');
      return true;
    }
    if (parseRequestUrl(request.url)?.pathname !== PEER_LINK_PATH) return false;
    const remoteAddress = request.socket.remoteAddress ?? '';
    // @req SEC-MSG-004 AC-2
    if (isFull(remoteAddress)) {
      refuseUpgrade(socket, '503 Service Unavailable');
      return true;
    }
    const challenge = options.manager.createChallenge?.();
    if (challenge) challenges.set(request, challenge);
    wss.handleUpgrade(request, socket, head, (ws) => {
      const place = Symbol(remoteAddress);
      unauthenticated.set(place, remoteAddress);
      let received = 0;
      // @req SEC-MSG-004 AC-3
      const countBytes = (chunk: Buffer) => {
        received += chunk.length;
        if (received > PEER_MAX_UNAUTHENTICATED_BYTES) ws.terminate();
      };
      const release = () => {
        unauthenticated.delete(place);
        socket.off('data', countBytes);
      };
      // Before the listener of ws, so nothing of a chunk that is too much is read as a message.
      socket.prependListener('data', countBytes);
      const handlers = options.manager.accept({
        send: (text) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(text);
        },
        close: () => {
          // After a bye that was sent just before; the place is held until the socket is gone.
          ws.close();
          if (unauthenticated.has(place)) setTimeout(() => ws.terminate(), UNAUTHENTICATED_CLOSE_MS).unref();
        },
        authenticated: release,
      }, {
        remoteAddress,
        headers: request.headers,
        encrypted: (request.socket as Partial<TLSSocket>).encrypted === true,
      }, challenge);
      ws.on('message', (data, isBinary) => {
        if (ws.readyState !== WebSocket.CLOSING) handlers.onText(isBinary ? '' : String(data));
      });
      ws.on('close', () => {
        release();
        handlers.onClose();
      });
      // ws closes the socket itself after an error (1009 for an oversized frame); only keep it from throwing.
      ws.on('error', () => {});
    });
    return true;
  };
}
